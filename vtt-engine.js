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
            points.set(`${Math.round(w.x1)},${Math.round(w.y1)}`, [w.x1, w.y1]);
            points.set(`${Math.round(w.x2)},${Math.round(w.y2)}`, [w.x2, w.y2]);
        });

        const intersects = [];
        points.forEach(([x, y]) => {
            const base = Math.atan2(y - cy, x - cx);
            [base - 0.0001, base, base + 0.0001].forEach(angle => {
                const ray = { x: cx, y: cy, dx: Math.cos(angle), dy: Math.sin(angle) };
                let closest = null;
                allWalls.forEach(w => {
                    const hit = this.getIntersection(ray, w);
                    if (hit && (!closest || hit.param < closest.param)) closest = hit;
                });
                if (closest) {
                    closest.angle = angle;
                    intersects.push(closest);
                }
            });
        });

        return intersects.sort((a, b) => a.angle - b.angle);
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

    // --- Varinha mágica (preenchimento por cor + detecção de borda) ---
    magicWand(startX, startY) {
        if (!this.hasMap) return;

        const w = this.mapImage.width;
        const h = this.mapImage.height;
        const sx = Math.floor(startX);
        const sy = Math.floor(startY);
        if (sx < 0 || sy < 0 || sx >= w || sy >= h) return;

        const off = document.createElement('canvas');
        off.width = w;
        off.height = h;
        const octx = off.getContext('2d');
        octx.drawImage(this.mapImage, 0, 0);

        let data;
        try {
            data = octx.getImageData(0, 0, w, h).data;
        } catch (e) {
            this.notify('O site desta imagem não permite usar a varinha mágica. Envie o mapa como arquivo.');
            return;
        }

        const s = (sy * w + sx) * 4;
        const targetR = data[s], targetG = data[s + 1], targetB = data[s + 2];

        if (targetR > 200 && targetG > 200 && targetB > 200) {
            this.notify('A varinha só detecta paredes escuras ou coloridas. Você clicou em uma área muito clara.');
            return;
        }

        const visited = new Uint8Array(w * h);
        const colorMatch = (i) => {
            const dr = data[i * 4] - targetR;
            const dg = data[i * 4 + 1] - targetG;
            const db = data[i * 4 + 2] - targetB;
            return (dr * dr + dg * dg + db * db) < 4000; // Tolerância
        };

        const stack = [sy * w + sx];
        const points = [];
        visited[stack[0]] = 1;
        const visit = (i) => {
            if (!visited[i] && colorMatch(i)) { visited[i] = 1; stack.push(i); }
        };
        while (stack.length > 0) {
            const i = stack.pop();
            const x = i % w;
            points.push(i);
            if (x > 0) visit(i - 1);
            if (x < w - 1) visit(i + 1);
            if (i >= w) visit(i - w);
            if (i < w * (h - 1)) visit(i + w);
        }

        if (points.length < 10) {
            this.notify('A área clicada é pequena demais para virar parede.');
            return;
        }

        // Pega só a borda e a simplifica em uma grade
        const gridSize = 20;
        const grid = new Map();
        points.forEach(i => {
            const x = i % w, y = Math.floor(i / w);
            const isBoundary = x === 0 || x === w - 1 || y === 0 || y === h - 1 ||
                !visited[i - w] || !visited[i + w] || !visited[i - 1] || !visited[i + 1];
            if (!isBoundary) return;
            const gx = Math.floor(x / gridSize), gy = Math.floor(y / gridSize);
            grid.set(`${gx},${gy}`, [gx, gy]);
        });

        // Liga cada ponto aos vizinhos da grade
        const newWalls = [];
        grid.forEach(([gx, gy]) => {
            [[1, 0], [0, 1], [1, 1], [1, -1]].forEach(([dx, dy]) => {
                if (grid.has(`${gx + dx},${gy + dy}`)) {
                    newWalls.push({
                        x1: gx * gridSize, y1: gy * gridSize,
                        x2: (gx + dx) * gridSize, y2: (gy + dy) * gridSize
                    });
                }
            });
        });

        if (this.walls.length + newWalls.length > 2000) {
            this.notify('Essa área geraria paredes demais e travaria a mesa. Clique em uma parede menor ou desenhe à mão.');
            return;
        }
        if (newWalls.length === 0) {
            this.notify('Nenhuma parede encontrada nesse ponto.');
            return;
        }

        this.walls.push(...newWalls);
        this.wallsChanged();
    }

    wallsChanged() {
        this.wallsVersion++;
        if (this.onWallsChange) this.onWallsChange(this.walls.slice());
    }

    eraseWallAt(world) {
        let closest = -1;
        let minDist = 15 / this.zoom;
        this.walls.forEach((w, i) => {
            const dx = w.x2 - w.x1, dy = w.y2 - w.y1;
            const l2 = dx * dx + dy * dy;
            const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((world.x - w.x1) * dx + (world.y - w.y1) * dy) / l2));
            const dist = Math.hypot(world.x - (w.x1 + t * dx), world.y - (w.y1 + t * dy));
            if (dist < minDist) {
                minDist = dist;
                closest = i;
            }
        });
        if (closest >= 0) {
            this.walls.splice(closest, 1);
            this.wallsChanged();
        }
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
                this.eraseWallAt(world);
            } else if (this.toolMode === 'magic_wand') {
                this.magicWand(world.x, world.y);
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

            const wall = this.hoveredWall;
            this.hoveredWall = null;
            this.wallStart = null;
            if (wall && this.isDM && e.type === 'pointerup' && Math.hypot(wall.x2 - wall.x1, wall.y2 - wall.y1) > 3) {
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
        const scale = Math.min(1, 2048 / Math.max(width, height));
        this.fogCanvas.width = Math.max(1, Math.round(width * scale));
        this.fogCanvas.height = Math.max(1, Math.round(height * scale));

        const fctx = this.fogCtx;
        fctx.setTransform(scale, 0, 0, scale, 0, 0);
        // O Mestre enxerga através da névoa para poder guiar; os jogadores não
        fctx.fillStyle = this.isDM ? 'rgba(0, 0, 0, 0.6)' : 'black';
        fctx.fillRect(0, 0, width, height);

        fctx.globalCompositeOperation = 'destination-out';
        fctx.fillStyle = 'black';
        allies.forEach(t => {
            const poly = this.getSightPolygon(t.x, t.y);
            if (poly.length === 0) return;
            fctx.beginPath();
            poly.forEach((p, i) => i === 0 ? fctx.moveTo(p.x, p.y) : fctx.lineTo(p.x, p.y));
            fctx.fill();
        });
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
