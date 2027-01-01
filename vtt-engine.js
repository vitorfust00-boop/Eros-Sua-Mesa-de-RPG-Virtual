class VTTEngine {
    constructor(canvasId) {
        this.canvas = document.getElementById(canvasId);
        this.ctx = this.canvas.getContext('2d');

        this.mapImage = null;
        this.hasMap = false;
        this.needsFit = false;
        this.mapRequest = 0;

        this.tokens = []; // {id, x, y, src, img, isAlly, isLocked, size, label}
        this.walls = [];  // {x1, y1, x2, y2}
        this.wallsVersion = 0;
        this.imageCache = new Map(); // src -> Image (evita recarregar e piscar a cada atualização)

        this.fogCanvas = document.createElement('canvas');
        this.fogCtx = this.fogCanvas.getContext('2d');
        this.fogKey = '';
        this.sightCache = new Map(); // visão pronta de cada aliado parado
        this.scan = null;            // pixels do mapa já lidos pela varinha
        this.undoStack = [];

        this.pan = { x: 0, y: 0 };
        this.zoom = 1;
        this.isDM = false;

        this.dragToken = null;
        this.dragOffset = { x: 0, y: 0 };
        this.wallStart = null;
        this.hoveredWall = null;

        this.toolMode = 'pan'; // pan, draw_wall, erase_wall, magic_wand

        // Callbacks para a sincronização
        this.onTokenMoved = null;  // (id, x, y)
        this.onWallsChange = null; // (walls)
        this.onMessage = null;     // (texto)
        this.onMapReady = null;    // (largura, altura)

        this.setupEvents();
        this.loop();
    }

    notify(text) {
        if (this.onMessage) this.onMessage(text);
    }

    setMap(url) {
        const request = ++this.mapRequest;
        this.hasMap = false;
        this.mapImage = null;
        this.fogKey = '';
        this.scan = null;
        this.undoStack = [];
        if (!url) return;

        const load = (useCors) => {
            const img = new Image();
            // Com CORS a varinha mágica consegue ler os pixels de imagens de outros sites
            if (useCors) img.crossOrigin = 'anonymous';
            img.onload = () => {
                if (request !== this.mapRequest) return; // já trocaram de mapa
                this.mapImage = img;
                this.hasMap = true;
                this.needsFit = true;
                if (this.onMapReady) this.onMapReady(img.width, img.height);
            };
            img.onerror = () => {
                if (request !== this.mapRequest) return;
                if (useCors) load(false); // o site não libera CORS: mostra mesmo assim
                else this.notify('Não foi possível carregar a imagem do mapa. Confira o link.');
            };
            img.src = url;
        };
        load(!url.startsWith('data:'));
    }

    setTokens(tokensArray) {
        const used = new Set();
        const draggingId = this.dragToken ? this.dragToken.id : null;
        const dragged = this.dragToken;

        this.tokens = tokensArray.map(t => {
            used.add(t.src);
            let img = this.imageCache.get(t.src);
            if (!img) {
                img = new Image();
                img.src = t.src;
                this.imageCache.set(t.src, img);
            }
            const token = { ...t, img };
            // Não interrompe o arrasto quando chega uma atualização da rede
            if (t.id === draggingId) {
                token.x = dragged.x;
                token.y = dragged.y;
            }
            return token;
        });

        if (draggingId) this.dragToken = this.tokens.find(t => t.id === draggingId) || null;
        for (const src of this.imageCache.keys()) if (!used.has(src)) this.imageCache.delete(src);
    }

    setWalls(wallsArray) {
        if (this.erasing) return; // não atrapalha quem está apagando
        const same = wallsArray.length === this.walls.length && wallsArray.every((w, i) => {
            const o = this.walls[i];
            return w.x1 === o.x1 && w.y1 === o.y1 && w.x2 === o.x2 && w.y2 === o.y2;
        });
        if (same) return; // nada mudou: mantém a névoa pronta
        this.walls = wallsArray.slice();
        this.wallsVersion++;
    }

    // Centro do que está visível na tela, dentro dos limites do mapa
    getViewCenter() {
        return this.clampToMap(this.screenToWorld(this.canvas.width / 2, this.canvas.height / 2));
    }

    clampToMap(p) {
        if (!this.hasMap) return p;
        return {
            x: Math.round(Math.max(1, Math.min(this.mapImage.width - 1, p.x))),
            y: Math.round(Math.max(1, Math.min(this.mapImage.height - 1, p.y)))
        };
    }

    // --- Core Math & Raycasting ---
    getIntersection(ray, segment) {
        const sdx = segment.x2 - segment.x1, sdy = segment.y2 - segment.y1;
        const det = ray.dx * sdy - ray.dy * sdx;
        if (Math.abs(det) < 0.001) return null;
        const px = segment.x1 - ray.x, py = segment.y1 - ray.y;
        const t = (px * sdy - py * sdx) / det;
        const u = (px * ray.dy - py * ray.dx) / det;
        if (t > 0 && u >= 0 && u <= 1) {
            return { x: ray.x + ray.dx * t, y: ray.y + ray.dy * t, param: t };
        }
        return null;
    }

    getSightPolygon(cx, cy) {
        if (!this.hasMap) return [];
        const width = this.mapImage.width;
        const height = this.mapImage.height;
        const allWalls = [
            ...this.walls,
            { x1: 0, y1: 0, x2: width, y2: 0 },
            { x1: width, y1: 0, x2: width, y2: height },
            { x1: width, y1: height, x2: 0, y2: height },
            { x1: 0, y1: height, x2: 0, y2: 0 }
        ];

        const points = new Map();
        allWalls.forEach(w => {
            points.set(Math.round(w.x1) * 100000 + Math.round(w.y1), [w.x1, w.y1]);
            points.set(Math.round(w.x2) * 100000 + Math.round(w.y2), [w.x2, w.y2]);
        });

        // Conta feita direto aqui, sem criar objetos: roda centenas de milhares de vezes
        const n = allWalls.length;
        const px = new Float64Array(n), py = new Float64Array(n), sx = new Float64Array(n), sy = new Float64Array(n);
        allWalls.forEach((w, i) => {
            px[i] = w.x1 - cx; py[i] = w.y1 - cy;
            sx[i] = w.x2 - w.x1; sy[i] = w.y2 - w.y1;
        });

        const polygon = [];
        points.forEach(([x, y]) => {
            const base = Math.atan2(y - cy, x - cx);
            for (let k = -1; k <= 1; k++) {
                const angle = base + k * 0.0001;
                const dx = Math.cos(angle), dy = Math.sin(angle);
                let best = Infinity;
                for (let i = 0; i < n; i++) {
                    const det = dx * sy[i] - dy * sx[i];
                    if (det < 0.001 && det > -0.001) continue;
                    const t = (px[i] * sy[i] - py[i] * sx[i]) / det;
                    if (t <= 0 || t >= best) continue;
                    const u = (px[i] * dy - py[i] * dx) / det;
                    if (u >= 0 && u <= 1) best = t;
                }
                if (best < Infinity) polygon.push({ x: cx + dx * best, y: cy + dy * best, angle });
            }
        });

        return polygon.sort((a, b) => a.angle - b.angle);
    }

    canPlayersSee(token) {
        if (token.isAlly) return true;
        return this.tokens.some(ally => {
            if (!ally.isAlly) return false;
            const ray = { x: ally.x, y: ally.y, dx: token.x - ally.x, dy: token.y - ally.y };
            return !this.walls.some(w => {
                const hit = this.getIntersection(ray, w);
                return hit && hit.param < 1;
            });
        });
    }

    // --- Varinha mágica: um toque encontra todas as paredes da mesma cor ---

    // Lê os pixels uma única vez por mapa, em tamanho reduzido
    getScan() {
        if (this.scan) return this.scan;
        const scale = Math.min(1, 800 / Math.max(this.mapImage.width, this.mapImage.height));
        const off = document.createElement('canvas');
        const w = off.width = Math.max(1, Math.round(this.mapImage.width * scale));
        const h = off.height = Math.max(1, Math.round(this.mapImage.height * scale));
        const octx = off.getContext('2d', { willReadFrequently: true });
        octx.drawImage(this.mapImage, 0, 0, w, h);
        const data = octx.getImageData(0, 0, w, h).data; // falha se o site da imagem não permitir
        this.scan = { w, h, data, scale };
        return this.scan;
    }

    // Cor média em volta de um ponto (ignora o granulado do desenho)
    averageColor({ w, h, data }, cx, cy) {
        let r = 0, g = 0, b = 0, n = 0;
        for (let y = Math.max(0, cy - 1); y <= Math.min(h - 1, cy + 1); y++) {
            for (let x = Math.max(0, cx - 1); x <= Math.min(w - 1, cx + 1); x++) {
                const i = (y * w + x) * 4;
                r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
            }
        }
        return [r / n, g / n, b / n];
    }

    // Marca com 1 todos os pixels parecidos com a cor
    colorMask({ w, h, data }, [r, g, b]) {
        const mask = new Uint8Array(w * h);
        let count = 0;
        for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
            const dr = data[p] - r, dg = data[p + 1] - g, db = data[p + 2] - b;
            if (dr * dr + dg * dg + db * db < 2500) { mask[i] = 1; count++; }
        }
        return { mask, ratio: count / mask.length };
    }

    // Engrossa (value = 1) ou afina (value = 0) as áreas marcadas em 1 pixel
    growMask(mask, w, h, value) {
        const out = mask.slice();
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const i = y * w + x;
                if (mask[i] === value) continue;
                if ((x > 0 && mask[i - 1] === value) || (x < w - 1 && mask[i + 1] === value) ||
                    (y > 0 && mask[i - w] === value) || (y < h - 1 && mask[i + w] === value)) out[i] = value;
            }
        }
        return out;
    }

    // Percorre o contorno das áreas marcadas e devolve voltas fechadas de pontos
    traceOutlines(mask, w, h) {
        const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x] === 1;
        const W = w + 1;
        const next = new Map(); // canto -> próximos cantos
        const edge = (x1, y1, x2, y2) => {
            const key = y1 * W + x1, to = y2 * W + x2;
            const list = next.get(key);
            if (list) list.push(to); else next.set(key, [to]);
        };
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                if (!mask[y * w + x]) continue;
                if (!at(x, y - 1)) edge(x, y, x + 1, y);
                if (!at(x + 1, y)) edge(x + 1, y, x + 1, y + 1);
                if (!at(x, y + 1)) edge(x + 1, y + 1, x, y + 1);
                if (!at(x - 1, y)) edge(x, y + 1, x, y);
            }
        }
        const loops = [];
        for (const start of next.keys()) {
            while (next.has(start)) {
                const loop = [];
                let current = start;
                do {
                    loop.push({ x: current % W, y: Math.floor(current / W) });
                    const list = next.get(current);
                    const to = list.pop();
                    if (list.length === 0) next.delete(current);
                    current = to;
                } while (current !== start);
                loops.push(loop);
            }
        }
        return loops;
    }

    // Troca centenas de pontinhos por poucas retas (Ramer-Douglas-Peucker)
    simplifyLoop(loop, tolerance) {
        let far = 0, farDist = -1;
        loop.forEach((p, i) => {
            const d = Math.hypot(p.x - loop[0].x, p.y - loop[0].y);
            if (d > farDist) { farDist = d; far = i; }
        });
        const points = [...loop, loop[0]];
        const keep = new Set([0, far, points.length - 1]);
        const pending = [[0, far], [far, points.length - 1]];
        while (pending.length) {
            const [a, b] = pending.pop();
            const A = points[a], B = points[b];
            const dx = B.x - A.x, dy = B.y - A.y, len = Math.hypot(dx, dy) || 1;
            let worst = tolerance, index = -1;
            for (let i = a + 1; i < b; i++) {
                const d = Math.abs((points[i].x - A.x) * dy - (points[i].y - A.y) * dx) / len;
                if (d > worst) { worst = d; index = i; }
            }
            if (index > 0) {
                keep.add(index);
                pending.push([a, index], [index, b]);
            }
        }
        return [...keep].sort((a, b) => a - b).map(i => points[i]);
    }

    distanceToWall(p, w) {
        const dx = w.x2 - w.x1, dy = w.y2 - w.y1;
        const l2 = dx * dx + dy * dy;
        const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - w.x1) * dx + (p.y - w.y1) * dy) / l2));
        return Math.hypot(p.x - (w.x1 + t * dx), p.y - (w.y1 + t * dy));
    }

    magicWand(startX, startY) {
        if (!this.hasMap) return;
        let scan;
        try {
            scan = this.getScan();
        } catch (e) {
            this.notify('O site desta imagem não permite usar a varinha mágica. Envie o mapa como arquivo.');
            return;
        }
        const { w, h, scale } = scan;
        const sx = Math.floor(startX * scale), sy = Math.floor(startY * scale);
        if (sx < 0 || sy < 0 || sx >= w || sy >= h) return;

        const FLOOR = 0.45; // cor que cobre quase metade do mapa é chão, não parede
        let found = this.colorMask(scan, this.averageColor(scan, sx, sy));

        if (found.ratio > FLOOR) {
            // O dedo é impreciso: procura ali perto a cor mais diferente do chão
            const floor = this.averageColor(scan, sx, sy);
            const reach = Math.min(25, Math.ceil(14 / this.zoom * scale));
            let best = null, bestDiff = 60;
            for (let y = Math.max(0, sy - reach); y <= Math.min(h - 1, sy + reach); y++) {
                for (let x = Math.max(0, sx - reach); x <= Math.min(w - 1, sx + reach); x++) {
                    if (Math.hypot(x - sx, y - sy) > reach) continue;
                    const c = this.averageColor(scan, x, y);
                    const diff = Math.hypot(c[0] - floor[0], c[1] - floor[1], c[2] - floor[2]);
                    if (diff > bestDiff) { bestDiff = diff; best = c; }
                }
            }
            if (best) found = this.colorMask(scan, best);
            if (!best || found.ratio > FLOOR) {
                this.notify('Isso parece ser o chão. Toque em cima de uma parede.');
                return;
            }
        }

        // Fecha furinhos do granulado
        let mask = this.growMask(found.mask, w, h, 1);
        mask = this.growMask(mask, w, h, 0);

        // Descarta manchas, letras e objetos pequenos
        const minLength = Math.max(w, h) * 0.07;
        const loops = this.traceOutlines(mask, w, h).filter(loop => {
            let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity, area = 0;
            loop.forEach((p, i) => {
                const q = loop[(i + 1) % loop.length];
                area += p.x * q.y - q.x * p.y;
                x1 = Math.min(x1, p.x); x2 = Math.max(x2, p.x);
                y1 = Math.min(y1, p.y); y2 = Math.max(y2, p.y);
            });
            return Math.max(x2 - x1, y2 - y1) >= minLength && Math.abs(area) / 2 >= 40;
        });

        // Se o mapa for muito detalhado, simplifica mais até ficar leve
        let segments = [];
        for (const tolerance of [1.5, 2.5, 4, 6]) {
            segments = [];
            loops.forEach(loop => {
                const points = this.simplifyLoop(loop, tolerance);
                for (let i = 1; i < points.length; i++) {
                    segments.push({
                        x1: Math.round(points[i - 1].x / scale), y1: Math.round(points[i - 1].y / scale),
                        x2: Math.round(points[i].x / scale), y2: Math.round(points[i].y / scale)
                    });
                }
            });
            if (segments.length <= 400) break;
        }

        if (segments.length === 0) {
            this.notify('Não encontrei parede nesse ponto. Toque bem em cima dela ou desenhe à mão.');
            return;
        }

        // Não repete parede que já existe
        const near = 6 / scale;
        const existing = this.walls;
        const newWalls = segments.filter(n => !existing.some(o =>
            this.distanceToWall({ x: n.x1, y: n.y1 }, o) < near && this.distanceToWall({ x: n.x2, y: n.y2 }, o) < near));
        if (newWalls.length < segments.length * 0.25) { // sobraram só pontinhas
            this.notify('Essas paredes já estão marcadas.');
            return;
        }
        if (existing.length + newWalls.length > 800) {
            this.notify('Esse mapa tem detalhes demais para a varinha. Desenhe as paredes principais à mão.');
            return;
        }

        this.saveUndo();
        this.walls.push(...newWalls);
        this.wallsChanged();
        this.notify('Paredes marcadas! Se pegou algo errado, use ↩️ para desfazer ou 🧹 para apagar.');
    }

    saveUndo() {
        this.undoStack.push(this.walls.slice());
        if (this.undoStack.length > 20) this.undoStack.shift();
    }

    undoWalls() {
        if (this.undoStack.length === 0) {
            this.notify('Não há nada para desfazer nas paredes.');
            return;
        }
        this.walls = this.undoStack.pop();
        this.wallsChanged();
    }

    wallsChanged() {
        this.wallsVersion++;
        if (this.onWallsChange) this.onWallsChange(this.walls.slice());
    }

    // Apaga a parede mais próxima; dá para arrastar e apagar várias
    eraseWallAt(world) {
        let closest = -1;
        let minDist = 15 / this.zoom;
        this.walls.forEach((w, i) => {
            const dist = this.distanceToWall(world, w);
            if (dist < minDist) { minDist = dist; closest = i; }
        });
        if (closest < 0) return;
        if (!this.erased) this.saveUndo();
        this.erased = true;
        this.walls.splice(closest, 1);
        this.wallsVersion++;
    }

    // --- Entrada (mouse, caneta e toque) ---
    screenToWorld(sx, sy) {
        return {
            x: (sx - this.pan.x) / this.zoom,
            y: (sy - this.pan.y) / this.zoom
        };
    }

    zoomAt(x, y, factor) {
        const newZoom = Math.max(0.1, Math.min(10, this.zoom * factor));
        const real = newZoom / this.zoom;
        this.pan.x = x - (x - this.pan.x) * real;
        this.pan.y = y - (y - this.pan.y) * real;
        this.zoom = newZoom;
    }

    findTokenAt(world) {
        for (let i = this.tokens.length - 1; i >= 0; i--) {
            const t = this.tokens[i];
            if (Math.hypot(world.x - t.x, world.y - t.y) >= t.size / 2) continue;
            if (this.isDM || (!t.isLocked && this.canPlayersSee(t))) return t;
        }
        return null;
    }

    setupEvents() {
        const pointers = new Map(); // dedos/mouse ativos
        let lastPinch = null;
        let wandPoint = null;

        const position = (e) => {
            const rect = this.canvas.getBoundingClientRect();
            return { x: e.clientX - rect.left, y: e.clientY - rect.top };
        };
        const pinchInfo = () => {
            const [a, b] = [...pointers.values()];
            return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, dist: Math.hypot(a.x - b.x, a.y - b.y) };
        };
        const finishDrag = () => {
            const t = this.dragToken;
            this.dragToken = null;
            if (t && this.onTokenMoved) this.onTokenMoved(t.id, t.x, t.y);
        };

        const finishErase = () => {
            if (this.erased) this.wallsChanged(); // envia uma vez só, no fim
            this.erasing = this.erased = false;
        };

        this.canvas.style.touchAction = 'none';

        this.canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            const p = position(e);
            this.zoomAt(p.x, p.y, e.deltaY > 0 ? 0.9 : 1.1);
        }, { passive: false });

        this.canvas.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            const p = position(e);
            pointers.set(e.pointerId, p);
            this.canvas.setPointerCapture(e.pointerId);

            if (pointers.size === 2) { // pinça: cancela o que o primeiro dedo começou
                finishDrag();
                finishErase();
                wandPoint = null;
                this.wallStart = null;
                this.hoveredWall = null;
                lastPinch = pinchInfo();
                return;
            }
            if (pointers.size > 2) return;

            const world = this.screenToWorld(p.x, p.y);
            if (this.toolMode === 'pan' || !this.isDM) {
                const token = this.findTokenAt(world);
                if (token) {
                    this.dragToken = token;
                    this.dragOffset = { x: token.x - world.x, y: token.y - world.y };
                }
            } else if (this.toolMode === 'draw_wall') {
                this.wallStart = world;
            } else if (this.toolMode === 'erase_wall') {
                this.erasing = true;
                this.erased = false;
                this.eraseWallAt(world);
            } else if (this.toolMode === 'magic_wand') {
                wandPoint = world; // só age ao soltar, para não disparar no gesto de zoom
            }
        });

        this.canvas.addEventListener('pointermove', (e) => {
            const last = pointers.get(e.pointerId);
            if (!last) return;
            const p = position(e);
            pointers.set(e.pointerId, p);

            if (pointers.size === 2 && lastPinch) {
                const now = pinchInfo();
                this.pan.x += now.x - lastPinch.x;
                this.pan.y += now.y - lastPinch.y;
                if (lastPinch.dist > 0) this.zoomAt(now.x, now.y, now.dist / lastPinch.dist);
                lastPinch = now;
                return;
            }
            if (pointers.size !== 1) return;

            const world = this.screenToWorld(p.x, p.y);
            if (this.dragToken) {
                const target = this.clampToMap({ x: world.x + this.dragOffset.x, y: world.y + this.dragOffset.y });
                this.dragToken.x = target.x;
                this.dragToken.y = target.y;
            } else if (this.erasing) {
                this.eraseWallAt(world);
            } else if (this.wallStart) {
                this.hoveredWall = { x1: this.wallStart.x, y1: this.wallStart.y, x2: world.x, y2: world.y };
            } else if (this.toolMode === 'pan' || !this.isDM) {
                this.pan.x += p.x - last.x;
                this.pan.y += p.y - last.y;
            }
        });

        const release = (e) => {
            if (!pointers.delete(e.pointerId)) return;
            lastPinch = null;
            finishDrag();
            finishErase();
            if (wandPoint && this.isDM && e.type === 'pointerup') this.magicWand(wandPoint.x, wandPoint.y);
            wandPoint = null;

            const wall = this.hoveredWall;
            this.hoveredWall = null;
            this.wallStart = null;
            if (wall && this.isDM && e.type === 'pointerup' && Math.hypot(wall.x2 - wall.x1, wall.y2 - wall.y1) > 3) {
                this.saveUndo();
                this.walls.push({
                    x1: Math.round(wall.x1), y1: Math.round(wall.y1),
                    x2: Math.round(wall.x2), y2: Math.round(wall.y2)
                });
                this.wallsChanged();
            }
        };
        this.canvas.addEventListener('pointerup', release);
        this.canvas.addEventListener('pointercancel', release);
    }

    // --- Névoa: desenhada em um canvas separado para não apagar o mapa ---
    updateFog() {
        const allies = this.tokens.filter(t => t.isAlly);
        const key = [this.mapRequest, this.isDM, this.wallsVersion, ...allies.map(t => `${t.x},${t.y}`)].join('|');
        if (key === this.fogKey) return; // nada mudou: reaproveita a névoa pronta
        this.fogKey = key;

        const { width, height } = this.mapImage;
        const scale = Math.min(1, 1024 / Math.max(width, height));
        this.fogCanvas.width = Math.max(1, Math.round(width * scale));
        this.fogCanvas.height = Math.max(1, Math.round(height * scale));

        const fctx = this.fogCtx;
        fctx.setTransform(scale, 0, 0, scale, 0, 0);
        // O Mestre enxerga através da névoa para poder guiar; os jogadores não
        fctx.fillStyle = this.isDM ? 'rgba(0, 0, 0, 0.6)' : 'black';
        fctx.fillRect(0, 0, width, height);

        fctx.globalCompositeOperation = 'destination-out';
        fctx.fillStyle = 'black';
        const sight = new Map();
        allies.forEach(t => {
            // Só recalcula a visão de quem se moveu
            const sightKey = `${this.mapRequest}|${this.wallsVersion}|${t.x},${t.y}`;
            const poly = this.sightCache.get(sightKey) || this.getSightPolygon(t.x, t.y);
            sight.set(sightKey, poly);
            if (poly.length === 0) return;
            fctx.beginPath();
            poly.forEach((p, i) => i === 0 ? fctx.moveTo(p.x, p.y) : fctx.lineTo(p.x, p.y));
            fctx.fill();
        });
        this.sightCache = sight;
        fctx.globalCompositeOperation = 'source-over';
    }

    drawLine(w) {
        this.ctx.beginPath();
        this.ctx.moveTo(w.x1, w.y1);
        this.ctx.lineTo(w.x2, w.y2);
        this.ctx.stroke();
    }

    // --- Render Loop ---
    loop() {
        requestAnimationFrame(() => this.loop());

        const width = this.canvas.clientWidth;
        const height = this.canvas.clientHeight;
        if (width === 0 || height === 0) return; // mapa escondido

        if (this.canvas.width !== width || this.canvas.height !== height) {
            // Mantém o mesmo ponto no centro ao girar o celular ou expandir
            this.pan.x += (width - this.canvas.width) / 2;
            this.pan.y += (height - this.canvas.height) / 2;
            this.canvas.width = width;
            this.canvas.height = height;
        }

        if (this.needsFit && this.hasMap) {
            this.needsFit = false;
            const fitX = width / this.mapImage.width, fitY = height / this.mapImage.height;
            // No celular mostra o mapa inteiro; no computador preenche a área
            const phone = window.matchMedia('(max-width: 768px), (max-height: 500px)').matches;
            this.zoom = phone ? Math.min(fitX, fitY) : Math.max(fitX, fitY);
            this.pan.x = (width - this.mapImage.width * this.zoom) / 2;
            this.pan.y = (height - this.mapImage.height * this.zoom) / 2;
        }

        const ctx = this.ctx;
        ctx.fillStyle = '#111';
        ctx.fillRect(0, 0, width, height);
        if (!this.hasMap) return;

        ctx.save();
        ctx.translate(this.pan.x, this.pan.y);
        ctx.scale(this.zoom, this.zoom);

        // 1. Mapa
        ctx.drawImage(this.mapImage, 0, 0);

        // 2. Névoa (só existe quando o Mestre colocou paredes)
        if (this.walls.length > 0) {
            this.updateFog();
            ctx.drawImage(this.fogCanvas, 0, 0, this.mapImage.width, this.mapImage.height);
        }

        // 3. Paredes (só o Mestre vê)
        if (this.isDM) {
            ctx.lineWidth = 2 / this.zoom;
            ctx.strokeStyle = 'red';
            this.walls.forEach(w => this.drawLine(w));
            if (this.hoveredWall) {
                ctx.strokeStyle = 'rgba(255, 0, 0, 0.5)';
                this.drawLine(this.hoveredWall);
            }
        }

        // 4. Tokens
        this.tokens.forEach(t => {
            if (!this.isDM && !this.canPlayersSee(t)) return;

            if (t.img.complete && t.img.naturalWidth > 0) {
                ctx.drawImage(t.img, t.x - t.size / 2, t.y - t.size / 2, t.size, t.size);
            } else {
                ctx.fillStyle = t.isAlly ? 'blue' : 'red';
                ctx.beginPath(); ctx.arc(t.x, t.y, t.size / 2, 0, Math.PI * 2); ctx.fill();
            }

            ctx.strokeStyle = t.isAlly ? '#66fcf1' : '#ff4b4b';
            ctx.lineWidth = 3;
            ctx.beginPath(); ctx.arc(t.x, t.y, t.size / 2, 0, Math.PI * 2); ctx.stroke();

            if (t.isLocked && this.isDM) {
                ctx.fillStyle = 'rgba(255,0,0,0.8)';
                ctx.font = '14px Arial';
                ctx.fillText('🔒', t.x - 7, t.y - t.size / 2 - 5);
            }
        });

        ctx.restore();
    }
}
window.VTTEngine = VTTEngine;
