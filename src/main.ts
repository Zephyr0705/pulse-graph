import {
  App,
  ItemView,
  Keymap,
  Plugin,
  PluginSettingTab,
  Setting,
  SettingDefinitionItem,
  SliderComponent,
  TFile,
  WorkspaceLeaf,
  debounce,
  getAllTags,
  requireApiVersion,
} from "obsidian";
import {
  Simulation,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
} from "d3-force";

const VIEW_TYPE = "pulse-graph-view";
const TAU = Math.PI * 2;

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

interface NGSettings {
  // background
  useThemeBackground: boolean;
  bgHue: number;
  bgSat: number;
  bgLight: number;
  bgGlow: number;
  // nodes
  nodeSize: number;
  nodeSizeByLinks: number;
  nodeHue: number;
  nodeHueRange: number;
  nodeSat: number;
  nodeLight: number;
  glowSize: number;
  glowOpacity: number;
  dimOthers: number;
  // idle links
  edgeHue: number;
  edgeSat: number;
  idleEdgeOpacity: number;
  idleEdgeWidth: number;
  // hover rays
  rayWidth: number;
  rayOpacity: number;
  rayCurve: number;
  accentRatio: number;
  accentHue: number;
  focusBloom: number;
  // pulses
  pulseSpeed: number;
  pulsesPerLink: number;
  pulseSize: number;
  pulseTrail: number;
  pulseHue: number;
  // layout / physics
  linkDistance: number;
  repelForce: number;
  centerForce: number;
  // behaviour
  showPanel: boolean;
  includeOrphans: boolean;
}

type NumKey = {
  [K in keyof NGSettings]: NGSettings[K] extends number ? K : never;
}[keyof NGSettings];

/** style: recolor/redraw only. layout: also node sizes (re-settle). physics: forces. rebuild: re-read vault. */
type ChangeKind = "style" | "layout" | "physics" | "rebuild";

const DEFAULT_SETTINGS: NGSettings = {
  useThemeBackground: false,
  bgHue: 222,
  bgSat: 50,
  bgLight: 4,
  bgGlow: 6,

  nodeSize: 1,
  nodeSizeByLinks: 1.5,
  nodeHue: 195,
  nodeHueRange: 70,
  nodeSat: 90,
  nodeLight: 72,
  glowSize: 1,
  glowOpacity: 0.85,
  dimOthers: 0.72,

  edgeHue: 224,
  edgeSat: 100,
  idleEdgeOpacity: 0.12,
  idleEdgeWidth: 0.8,

  rayWidth: 1,
  rayOpacity: 1,
  rayCurve: 0.3,
  accentRatio: 0.26,
  accentHue: 36,
  focusBloom: 1,

  pulseSpeed: 1,
  pulsesPerLink: 2,
  pulseSize: 13,
  pulseTrail: 4,
  pulseHue: 205,

  linkDistance: 46,
  repelForce: 70,
  centerForce: 0.04,

  showPanel: true,
  includeOrphans: true,
};

/* ------------------------------------------------------------------ */
/* Graph types & helpers                                               */
/* ------------------------------------------------------------------ */

interface GNode {
  id: string;
  title: string;
  folder: string;
  grp: number;
  deg: number;
  r: number;
  hue: number;
  seed: number;
  color: string;
  glow: HTMLCanvasElement;
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  fx?: number | null;
  fy?: number | null;
  index?: number;
}

interface GLink {
  source: GNode;
  target: GNode;
  index?: number;
}

interface PointerState {
  x: number;
  y: number;
  node: GNode | null;
  moved: boolean;
  tx: number;
  ty: number;
  touch: boolean;
}

function hash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function wrapHue(h: number): number {
  return ((h % 360) + 360) % 360;
}

const spriteCache = new Map<string, HTMLCanvasElement>();

/** Soft radial glow, cached per (hue, saturation, lightness). */
function glowSprite(hue: number, sat: number, light: number): HTMLCanvasElement {
  const h = Math.round(wrapHue(hue) / 4) * 4;
  const sa = Math.round(sat);
  const li = Math.round(light);
  const key = `${h}|${sa}|${li}`;
  const cached = spriteCache.get(key);
  if (cached) return cached;
  if (spriteCache.size > 600) spriteCache.clear();

  const c = createEl("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  if (g) {
    const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, `hsla(${h}, ${sa}%, ${li}%, 1)`);
    gr.addColorStop(0.16, `hsla(${h}, ${sa}%, ${li}%, 0.6)`);
    gr.addColorStop(0.45, `hsla(${h}, ${sa}%, ${Math.max(30, li - 15)}%, 0.14)`);
    gr.addColorStop(1, `hsla(${h}, ${sa}%, ${li}%, 0)`);
    g.fillStyle = gr;
    g.fillRect(0, 0, 64, 64);
  }
  spriteCache.set(key, c);
  return c;
}

/* ------------------------------------------------------------------ */
/* View                                                                */
/* ------------------------------------------------------------------ */

class PulseGraphView extends ItemView {
  private plugin: PulseGraphPlugin;

  private canvas!: HTMLCanvasElement;
  private ctx!: CanvasRenderingContext2D;
  private panel!: HTMLDivElement;

  private nodes: GNode[] = [];
  private links: GLink[] = [];
  private adj = new Map<string, GNode[]>();
  private byId = new Map<string, GNode>();
  private sim: Simulation<GNode, GLink> | null = null;

  private k = 1;
  private tx = 0;
  private ty = 0;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private needsFit = true;

  private hover: GNode | null = null;
  private focus: GNode | null = null;
  private nbrSet = new Set<GNode>();
  private hoverT = 0;
  private pulseT = 0;
  private activeId: string | null = null;

  private raf: number | null = null;
  private lastT = 0;
  private down: PointerState | null = null;
  private pointers = new Map<number, { x: number; y: number }>();
  private pinch: { dist: number; k: number; wx: number; wy: number } | null = null;

  /** True when the graph is drawn on a light background. */
  private light = false;
  /** Fingerprint of the notes and links currently shown. */
  private signature = "";

  private panelNode: GNode | null = null;
  private panelToken = 0;
  private excerptCache = new Map<string, string>();

  constructor(leaf: WorkspaceLeaf, plugin: PulseGraphPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Pulse Graph";
  }

  getIcon(): string {
    return "network";
  }

  private scheduleRebuild = debounce(() => this.rebuild(), 1500, true);

  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("pulse-graph-view");
    this.applyBackground();

    this.canvas = root.createEl("canvas");
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    this.ctx = ctx;
    this.panel = root.createDiv({ cls: "ng-panel" });

    const ro = new ResizeObserver(() => this.resize());
    ro.observe(root);
    this.register(() => ro.disconnect());

    this.registerDomEvent(this.canvas, "pointerdown", (e) => this.onPointerDown(e));
    this.registerDomEvent(this.canvas, "pointermove", (e) => this.onPointerMove(e));
    this.registerDomEvent(this.canvas, "pointerup", (e) => this.onPointerUp(e));
    this.registerDomEvent(this.canvas, "pointercancel", (e) => this.onPointerCancel(e));
    this.registerDomEvent(this.canvas, "pointerleave", (e) => {
      // Lifting a finger also "leaves" the canvas; keep the tapped note lit.
      if (!this.down && e.pointerType !== "touch") this.setHover(null);
    });
    this.registerDomEvent(this.canvas, "wheel", (e) => this.onWheel(e), { passive: false });

    const mc = this.app.metadataCache;
    this.registerEvent(mc.on("resolved", this.scheduleRebuild));
    this.registerEvent(mc.on("changed", this.scheduleRebuild));
    this.registerEvent(mc.on("deleted", this.scheduleRebuild));
    this.registerEvent(this.app.vault.on("rename", this.scheduleRebuild));
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        this.activeId = file ? file.path : null;
        this.requestRender();
      })
    );
    this.registerEvent(this.app.workspace.on("css-change", () => this.applySettings("style")));
    this.activeId = this.app.workspace.getActiveFile()?.path ?? null;

    this.app.workspace.onLayoutReady(() => {
      this.rebuild();
      this.resize();
    });
  }

  async onClose(): Promise<void> {
    this.scheduleRebuild.cancel();
    this.sim?.stop();
    if (this.raf != null) window.cancelAnimationFrame(this.raf);
    this.raf = null;
  }

  /** Called by the plugin whenever a setting changes. */
  applySettings(kind: ChangeKind): void {
    if (!this.ctx) return;
    this.applyBackground();
    if (kind === "rebuild") {
      this.rebuild(true);
    } else {
      this.restyleAll();
      if (kind === "physics") {
        this.configureForces();
        this.sim?.alpha(0.5).restart();
      } else if (kind === "layout") {
        this.configureForces();
        if (this.sim) this.sim.alpha(Math.max(this.sim.alpha(), 0.15)).restart();
      }
    }
    this.updatePanel();
    this.requestRender();
  }

  private applyBackground(): void {
    const s = this.plugin.settings;
    const root = this.contentEl;
    this.light = s.useThemeBackground
      ? root.ownerDocument.body.hasClass("theme-light")
      : s.bgLight + s.bgGlow / 2 >= 50;
    root.toggleClass("ng-themebg", s.useThemeBackground);
    root.toggleClass("ng-dark", !s.useThemeBackground && !this.light);
    root.style.setProperty("--ng-bg-edge", `hsl(${s.bgHue}, ${s.bgSat}%, ${s.bgLight}%)`);
    root.style.setProperty(
      "--ng-bg-center",
      `hsl(${s.bgHue}, ${s.bgSat}%, ${clamp(s.bgLight + s.bgGlow, 0, 100)}%)`
    );
  }

  /* ---------------------------- data ------------------------------ */

  private styleNode(n: GNode): void {
    const s = this.plugin.settings;
    n.hue = wrapHue(s.nodeHue + ((n.grp % 1000) / 1000) * s.nodeHueRange);
    // Pale colors vanish on a light background, so darken them there.
    const l = this.light ? s.nodeLight * 0.65 : s.nodeLight;
    n.color = `hsl(${n.hue}, ${s.nodeSat}%, ${l}%)`;
    n.glow = glowSprite(n.hue, s.nodeSat, Math.max(30, l - 10));
    n.r =
      s.nodeSize *
      (2.2 + Math.min(Math.sqrt(n.deg) * s.nodeSizeByLinks, 6 * s.nodeSizeByLinks));
  }

  private restyleAll(): void {
    for (const n of this.nodes) this.styleNode(n);
  }

  private configureForces(): void {
    if (!this.sim) return;
    const s = this.plugin.settings;
    this.sim
      .force("link", forceLink<GNode, GLink>(this.links).distance(s.linkDistance))
      .force("charge", forceManyBody<GNode>().strength(-s.repelForce).distanceMax(420))
      .force("x", forceX<GNode>(0).strength(s.centerForce))
      .force("y", forceY<GNode>(0).strength(s.centerForce))
      .force("collide", forceCollide<GNode>().radius((d) => d.r + 2));
  }

  private rebuild(force = false): void {
    if (!this.ctx) return;
    // Never swap the nodes out from under an ongoing drag.
    if (this.down && !force) {
      this.scheduleRebuild();
      return;
    }
    const s = this.plugin.settings;
    const resolved = this.app.metadataCache.resolvedLinks;
    const prev = this.byId;
    const first = prev.size === 0;
    const files = this.app.vault.getMarkdownFiles();
    const spread = 30 * Math.sqrt(files.length + 1);
    const placeholder = glowSprite(200, 90, 60);

    const map = new Map<string, GNode>();
    const fresh = new Set<string>();
    for (const f of files) {
      const old = prev.get(f.path);
      const top = f.path.includes("/") ? f.path.split("/")[0] : "";
      const parent = f.parent && f.parent.path !== "/" ? f.parent.path : "";
      map.set(f.path, {
        id: f.path,
        title: f.basename,
        folder: parent,
        grp: hash(top),
        deg: 0,
        r: 3,
        hue: 200,
        seed: hash(f.path),
        color: "#88aaff",
        glow: placeholder,
        x: old ? old.x : (Math.random() - 0.5) * spread,
        y: old ? old.y : (Math.random() - 0.5) * spread,
      });
      if (!old) fresh.add(f.path);
    }

    const seen = new Set<string>();
    let links: GLink[] = [];
    const adj = new Map<string, GNode[]>();
    for (const [src, targets] of Object.entries(resolved)) {
      const a = map.get(src);
      if (!a) continue;
      for (const dst of Object.keys(targets)) {
        const b = map.get(dst);
        if (!b || a === b) continue;
        const key = src < dst ? `${src}\n${dst}` : `${dst}\n${src}`;
        if (seen.has(key)) continue;
        seen.add(key);
        links.push({ source: a, target: b });
        if (!adj.has(a.id)) adj.set(a.id, []);
        if (!adj.has(b.id)) adj.set(b.id, []);
        adj.get(a.id)!.push(b);
        adj.get(b.id)!.push(a);
      }
    }

    // Editing text fires the same events as adding links. If no note or link
    // changed, keep the settled layout and only refresh the panel.
    const signature = `${Array.from(map.keys()).sort().join("\n")}\n\n${Array.from(seen).sort().join("\n")}`;
    if (!force && !first && signature === this.signature) {
      this.panelNode = null;
      this.updatePanel();
      return;
    }
    this.signature = signature;

    for (const n of map.values()) {
      n.deg = adj.get(n.id)?.length ?? 0;
      this.styleNode(n);
    }

    // New notes appear next to a linked neighbour instead of at a random spot.
    if (!first) {
      for (const id of fresh) {
        const n = map.get(id);
        const nb = n ? adj.get(id)?.find((m) => !fresh.has(m.id)) : undefined;
        if (n && nb) {
          n.x = nb.x + (Math.random() - 0.5) * 20;
          n.y = nb.y + (Math.random() - 0.5) * 20;
        }
      }
    }

    let nodes = Array.from(map.values());
    if (!s.includeOrphans) {
      nodes = nodes.filter((n) => n.deg > 0);
      const keep = new Set(nodes);
      links = links.filter((l) => keep.has(l.source) && keep.has(l.target));
    }

    this.sim?.stop();
    this.nodes = nodes;
    this.links = links;
    this.adj = adj;
    this.byId = new Map(nodes.map((n) => [n.id, n]));

    if (this.hover) this.hover = this.byId.get(this.hover.id) ?? null;
    this.focus = null;
    this.panelNode = null;

    this.sim = forceSimulation<GNode>(nodes)
      .alphaDecay(0.035)
      .on("tick", () => this.requestRender());
    this.configureForces();

    if (first) {
      this.sim.stop();
      const ticks = nodes.length < 1500 ? 150 : 60;
      for (let i = 0; i < ticks; i++) this.sim.tick();
      this.needsFit = true;
    }
    this.sim.alpha(first || !force ? 0.15 : 0.4).restart();

    if (this.w > 0 && this.needsFit && nodes.length) {
      this.fit();
      this.needsFit = false;
    }
    this.updatePanel();
    this.requestRender();
  }

  private fit(): void {
    if (!this.nodes.length || !this.w) return;
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const n of this.nodes) {
      if (n.x < x0) x0 = n.x;
      if (n.x > x1) x1 = n.x;
      if (n.y < y0) y0 = n.y;
      if (n.y > y1) y1 = n.y;
    }
    const bw = Math.max(1, x1 - x0) + 80;
    const bh = Math.max(1, y1 - y0) + 80;
    this.k = clamp(Math.min(this.w / bw, this.h / bh), 0.05, 2);
    this.tx = this.w / 2 - ((x0 + x1) / 2) * this.k;
    this.ty = this.h / 2 - ((y0 + y1) / 2) * this.k;
  }

  private resize(): void {
    if (!this.canvas) return;
    const rect = this.contentEl.getBoundingClientRect();
    const w = Math.floor(rect.width);
    const h = Math.floor(rect.height);
    if (w === 0 || h === 0) return;
    this.dpr = window.devicePixelRatio || 1;
    this.w = w;
    this.h = h;
    this.canvas.width = Math.floor(w * this.dpr);
    this.canvas.height = Math.floor(h * this.dpr);
    if (this.needsFit && this.nodes.length) {
      this.fit();
      this.needsFit = false;
    }
    this.requestRender();
  }

  /* ------------------------- interaction -------------------------- */

  private localPos(e: MouseEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private pick(sx: number, sy: number, touch = false): GNode | null {
    const wx = (sx - this.tx) / this.k;
    const wy = (sy - this.ty) / this.k;
    const pad = (touch ? 12 : 4) / this.k;
    let best: GNode | null = null;
    let bd = Infinity;
    for (const n of this.nodes) {
      const dx = n.x - wx;
      const dy = n.y - wy;
      const rr = n.r + pad;
      const d = dx * dx + dy * dy;
      if (d < rr * rr && d < bd) {
        bd = d;
        best = n;
      }
    }
    return best;
  }

  /** Let go of a dragged node and forget the current press. */
  private releaseDown(): PointerState | null {
    const d = this.down;
    this.down = null;
    if (d?.node) {
      d.node.fx = null;
      d.node.fy = null;
      if (d.moved) this.sim?.alphaTarget(0);
    }
    return d;
  }

  private pinchState(): { dist: number; x: number; y: number } {
    const [a, b] = Array.from(this.pointers.values());
    return {
      dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
    };
  }

  private onPointerDown(e: PointerEvent): void {
    // Left and middle buttons only; right click must not open notes.
    if (e.button > 1) return;
    this.canvas.setPointerCapture(e.pointerId);
    const p = this.localPos(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size > 1) {
      this.releaseDown();
      if (this.pointers.size === 2) {
        const c = this.pinchState();
        this.pinch = {
          dist: c.dist,
          k: this.k,
          wx: (c.x - this.tx) / this.k,
          wy: (c.y - this.ty) / this.k,
        };
      }
      return;
    }
    const touch = e.pointerType === "touch";
    this.down = {
      x: p.x,
      y: p.y,
      node: this.pick(p.x, p.y, touch),
      moved: false,
      tx: this.tx,
      ty: this.ty,
      touch,
    };
  }

  private onPointerMove(e: PointerEvent): void {
    const p = this.localPos(e);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, p);
    if (this.pinch) {
      if (this.pointers.size === 2) {
        const c = this.pinchState();
        this.k = clamp((this.pinch.k * c.dist) / this.pinch.dist, 0.05, 8);
        this.tx = c.x - this.pinch.wx * this.k;
        this.ty = c.y - this.pinch.wy * this.k;
        this.requestRender();
      }
      return;
    }
    const d = this.down;
    if (d) {
      const dx = p.x - d.x;
      const dy = p.y - d.y;
      if (!d.moved && Math.hypot(dx, dy) > 4) {
        d.moved = true;
        if (d.node) this.sim?.alphaTarget(0.25).restart();
      }
      if (d.moved) {
        if (d.node) {
          d.node.fx = (p.x - this.tx) / this.k;
          d.node.fy = (p.y - this.ty) / this.k;
        } else {
          this.tx = d.tx + dx;
          this.ty = d.ty + dy;
        }
        this.requestRender();
        return;
      }
    }
    if (e.pointerType !== "touch") this.setHover(this.pick(p.x, p.y));
  }

  private onPointerCancel(e: PointerEvent): void {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    this.releaseDown();
  }

  private onPointerUp(e: PointerEvent): void {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    const d = this.releaseDown();
    if (!d || d.moved) return;

    if (d.touch) {
      // Touch has no hover: first tap shows the pulses, second tap opens.
      if (d.node && this.hover !== d.node) this.setHover(d.node);
      else if (d.node) this.openNode(d.node, e);
      else this.setHover(null);
      return;
    }
    if (d.node) this.openNode(d.node, e);
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const p = this.localPos(e);
    const speed = e.ctrlKey ? 0.01 : 0.0015;
    const nk = clamp(this.k * Math.exp(-e.deltaY * speed), 0.05, 8);
    const ratio = nk / this.k;
    this.tx = p.x - (p.x - this.tx) * ratio;
    this.ty = p.y - (p.y - this.ty) * ratio;
    this.k = nk;
    this.requestRender();
  }

  private openNode(n: GNode, e: MouseEvent | PointerEvent): void {
    const f = this.app.vault.getAbstractFileByPath(n.id);
    if (f instanceof TFile) {
      const leaf = this.app.workspace.getLeaf(Keymap.isModEvent(e));
      void leaf.openFile(f);
    }
  }

  private setHover(n: GNode | null): void {
    if (this.hover === n) return;
    this.hover = n;
    this.canvas.toggleClass("ng-pointer", !!n);
    this.updatePanel();
    this.requestRender();
  }

  /* --------------------------- panel ------------------------------ */

  private updatePanel(): void {
    if (!this.panel) return;
    const n = this.hover;
    if (!n || !this.plugin.settings.showPanel) {
      this.panel.removeClass("is-visible");
      this.panelNode = null;
      return;
    }
    if (this.panelNode !== n) {
      this.panelNode = n;
      this.panel.empty();
      this.panel.createDiv({ cls: "ng-title", text: n.title });
      this.panel.createDiv({
        cls: "ng-meta",
        text: `${n.deg} links` + (n.folder ? ` · ${n.folder}` : ""),
      });
      const file = this.app.vault.getAbstractFileByPath(n.id);
      if (file instanceof TFile) {
        const cache = this.app.metadataCache.getFileCache(file);
        const tags = cache ? getAllTags(cache) : null;
        if (tags && tags.length) {
          const row = this.panel.createDiv({ cls: "ng-tags" });
          for (const t of tags.slice(0, 6)) row.createSpan({ cls: "ng-tag", text: t });
        }
        const ex = this.panel.createDiv({ cls: "ng-excerpt" });
        const token = ++this.panelToken;
        void this.excerpt(file).then((t) => {
          if (token === this.panelToken) ex.setText(t);
        });
      }
    }
    this.panel.addClass("is-visible");
    this.placePanel();
  }

  private placePanel(): void {
    const n = this.hover;
    if (!n || !this.panelNode) return;
    const pw = 280;
    const ph = this.panel.offsetHeight;
    let x = n.x * this.k + this.tx + 16;
    let y = n.y * this.k + this.ty + 16;
    if (x + pw > this.w - 8) x = n.x * this.k + this.tx - pw - 16;
    if (y + ph > this.h - 8) y = this.h - ph - 8;
    x = Math.max(8, x);
    y = Math.max(8, y);
    this.panel.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }

  private async excerpt(file: TFile): Promise<string> {
    const key = `${file.path}:${file.stat.mtime}`;
    const hit = this.excerptCache.get(key);
    if (hit !== undefined) return hit;
    let text = "";
    try {
      const raw = await this.app.vault.cachedRead(file);
      text = raw
        .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
        .replace(/^#{1,6}\s.*$/gm, "")
        .replace(/!?\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_m, a: string, b?: string) => b || a)
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/[*_`>~]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (text.length > 170) text = text.slice(0, 170) + "…";
    } catch {
      text = "";
    }
    if (this.excerptCache.size > 200) this.excerptCache.clear();
    this.excerptCache.set(key, text);
    return text;
  }

  /* -------------------------- rendering --------------------------- */

  private requestRender(): void {
    if (this.raf != null || !this.ctx) return;
    this.lastT = performance.now();
    this.raf = window.requestAnimationFrame(this.frame);
  }

  private frame = (now: number): void => {
    this.raf = null;
    const dt = clamp((now - this.lastT) / 1000, 0, 0.05);
    this.lastT = now;
    const s = this.plugin.settings;

    if (this.hover && this.focus !== this.hover) {
      this.focus = this.hover;
      this.nbrSet = new Set(this.adj.get(this.hover.id) ?? []);
      this.nbrSet.add(this.hover);
      this.hoverT = 0;
    }
    const target = this.hover ? 1 : 0;
    if (this.hoverT !== target) {
      const step = dt * 8;
      this.hoverT =
        target > this.hoverT
          ? Math.min(target, this.hoverT + step)
          : Math.max(target, this.hoverT - step);
    }
    if (!this.hover && this.hoverT === 0) this.focus = null;
    if (this.focus) this.pulseT += dt * s.pulseSpeed;

    this.draw();
    this.placePanel();

    const simActive = this.sim ? this.sim.alpha() > this.sim.alphaMin() : false;
    if (simActive || this.focus || (this.down && this.down.moved)) {
      this.raf = window.requestAnimationFrame(this.frame);
    }
  };

  private draw(): void {
    const { ctx, w, h, dpr, k, tx, ty } = this;
    if (!w || !h) return;
    const s = this.plugin.settings;
    const hT = this.hoverT;
    const focus = this.focus;
    const nbr = focus ? this.nbrSet : null;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * tx, dpr * ty);

    const vx0 = -tx / k - 30 / k;
    const vy0 = -ty / k - 30 / k;
    const vx1 = (w - tx) / k + 30 / k;
    const vy1 = (h - ty) / k + 30 / k;

    // Idle edges: faint, all drawn in one path.
    const idleA = s.idleEdgeOpacity * (1 - 0.65 * hT);
    if (idleA > 0.003 && s.idleEdgeWidth > 0 && this.links.length) {
      ctx.strokeStyle = `hsla(${s.edgeHue}, ${s.edgeSat}%, ${this.light ? 40 : 74}%, ${idleA})`;
      ctx.lineWidth = s.idleEdgeWidth / k;
      ctx.beginPath();
      for (const l of this.links) {
        ctx.moveTo(l.source.x, l.source.y);
        ctx.lineTo(l.target.x, l.target.y);
      }
      ctx.stroke();
    }

    // Nodes
    for (const n of this.nodes) {
      if (n.x < vx0 || n.x > vx1 || n.y < vy0 || n.y > vy1) continue;
      const rel = !nbr || nbr.has(n);
      const a = rel ? 1 : 1 - s.dimOthers * hT;
      if (s.glowSize > 0 && s.glowOpacity > 0) {
        const sz = n.r * 7 * s.glowSize;
        ctx.globalAlpha = a * s.glowOpacity;
        ctx.drawImage(n.glow, n.x - sz / 2, n.y - sz / 2, sz, sz);
      }
      ctx.globalAlpha = a;
      ctx.fillStyle = n.color;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r, 0, TAU);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Ring on the note that is open in the editor
    const active = this.activeId ? this.byId.get(this.activeId) : undefined;
    if (active) {
      ctx.strokeStyle = this.light ? "rgba(0, 0, 0, 0.55)" : "rgba(255, 255, 255, 0.55)";
      ctx.lineWidth = 1 / k;
      ctx.beginPath();
      ctx.arc(active.x, active.y, active.r + 3 / k + 1.5, 0, TAU);
      ctx.stroke();
    }

    // Rays + travelling pulses from the hovered node
    if (focus && hT > 0) {
      const fx = focus.x;
      const fy = focus.y;
      const list = this.adj.get(focus.id) ?? [];
      const perLink = Math.max(0, Math.round(s.pulsesPerLink));
      const trail = Math.max(0, Math.round(s.pulseTrail));
      const ro = s.rayOpacity;
      ctx.lineCap = "round";

      for (const n of list) {
        const r1 = (n.seed % 1000) / 1000;
        const r2 = ((n.seed >>> 10) % 1000) / 1000;
        const warm = r1 < s.accentRatio;
        const dx = n.x - fx;
        const dy = n.y - fy;
        const c = (r2 - 0.5) * s.rayCurve;
        const cx = (fx + n.x) / 2 - dy * c;
        const cy = (fy + n.y) / 2 + dx * c;

        if (s.rayWidth > 0 && ro > 0) {
          const g = ctx.createLinearGradient(fx, fy, n.x, n.y);
          g.addColorStop(
            0,
            warm
              ? `hsla(${s.accentHue}, 100%, 62%, ${0.9 * hT * ro})`
              : `hsla(${focus.hue}, 95%, 68%, ${0.85 * hT * ro})`
          );
          g.addColorStop(1, `hsla(${n.hue}, 90%, 62%, ${0.3 * hT * ro})`);
          ctx.strokeStyle = g;
          ctx.lineWidth = ((warm ? 1.2 : 1) * s.rayWidth) / k;
          ctx.beginPath();
          ctx.moveTo(fx, fy);
          ctx.quadraticCurveTo(cx, cy, n.x, n.y);
          ctx.stroke();
        }

        if (perLink === 0 || s.pulseSize <= 0) continue;
        const sprite = warm
          ? glowSprite(s.accentHue + 2, 100, this.light ? 48 : 62)
          : glowSprite(s.pulseHue + (r2 - 0.5) * 30, 100, this.light ? 48 : 78);
        const speed = 0.32 * (0.7 + r1 * 0.6);
        for (let p = 0; p < perLink; p++) {
          const t = (this.pulseT * speed + r2 + p / perLink) % 1;
          for (let j = 0; j <= trail; j++) {
            const tt = t - j * 0.022;
            if (tt < 0) break;
            const u = 1 - tt;
            const px = u * u * fx + 2 * u * tt * cx + tt * tt * n.x;
            const py = u * u * fy + 2 * u * tt * cy + tt * tt * n.y;
            const size = (s.pulseSize * (1 - (0.55 * j) / (trail + 1))) / k;
            ctx.globalAlpha = hT * (1 - j / (trail + 1));
            ctx.drawImage(sprite, px - size / 2, py - size / 2, size, size);
          }
        }
      }
      ctx.globalAlpha = 1;

      // Bloom on the hovered node
      if (s.focusBloom > 0) {
        const gs = focus.r * 16 * s.focusBloom;
        ctx.globalAlpha = 0.9 * hT;
        ctx.drawImage(focus.glow, fx - gs / 2, fy - gs / 2, gs, gs);
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = this.light ? "#1b2233" : "#ffffff";
      ctx.beginPath();
      ctx.arc(fx, fy, focus.r * 0.9, 0, TAU);
      ctx.fill();

      if (!s.showPanel) {
        ctx.font = `${12 / k}px sans-serif`;
        ctx.fillStyle = this.light ? `rgba(27, 34, 51, ${hT})` : `rgba(220, 230, 255, ${hT})`;
        ctx.fillText(focus.title, fx + focus.r + 6 / k, fy + 4 / k);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export default class PulseGraphPlugin extends Plugin {
  settings: NGSettings = { ...DEFAULT_SETTINGS };

  private persist = debounce(() => void this.saveData(this.settings), 400, true);

  async onload(): Promise<void> {
    await this.loadSettings();
    this.registerView(VIEW_TYPE, (leaf) => new PulseGraphView(leaf, this));
    this.addRibbonIcon("network", "Open Pulse Graph", () => void this.activateView());
    this.addCommand({
      id: "open",
      name: "Open graph",
      callback: () => void this.activateView(),
    });
    this.addSettingTab(new NGSettingTab(this.app, this));
  }

  onunload(): void {
    void this.saveData(this.settings);
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | undefined = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    void workspace.revealLeaf(leaf);
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as (Partial<NGSettings> & { alwaysDark?: boolean }) | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded ?? {});
    // v0.1 had a single "alwaysDark" toggle.
    if (loaded && loaded.alwaysDark === false && loaded.useThemeBackground === undefined) {
      this.settings.useThemeBackground = true;
    }
    delete (this.settings as unknown as Record<string, unknown>).alwaysDark;
  }

  /** Apply a settings change to every open view and save it (debounced). */
  changed(kind: ChangeKind = "style"): void {
    this.persist();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const v = leaf.view;
      if (v instanceof PulseGraphView) v.applySettings(kind);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Settings tab                                                        */
/* ------------------------------------------------------------------ */

/** One line in the settings tab. Both settings APIs below are fed from these. */
interface SettingRow {
  name: string;
  desc: string;
  build: (setting: Setting) => void;
}

interface SettingSection {
  heading: string;
  rows: SettingRow[];
}

type BoolKey = {
  [K in keyof NGSettings]: NGSettings[K] extends boolean ? K : never;
}[keyof NGSettings];

class NGSettingTab extends PluginSettingTab {
  private plugin: PulseGraphPlugin;
  /** For each setting, puts its current value back into its control. */
  private showCurrent = new Map<keyof NGSettings, () => void>();

  constructor(app: App, plugin: PulseGraphPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  private slider(
    name: string,
    desc: string,
    key: NumKey,
    min: number,
    max: number,
    step: number,
    kind: ChangeKind = "style"
  ): SettingRow {
    const build = (setting: Setting): void => {
      const s = this.plugin.settings;
      let comp: SliderComponent | undefined;
      setting
        .addSlider((sl) => {
          comp = sl;
          this.showCurrent.set(key, () => void sl.setValue(s[key]));
          sl.setLimits(min, max, step)
            .setValue(s[key])
            .onChange((v) => {
              s[key] = v;
              this.plugin.changed(kind);
            });
          // Newer versions always show the value next to the slider.
          if (!requireApiVersion("1.13.0")) sl.setDynamicTooltip();
        })
        .addExtraButton((b) =>
          b
            .setIcon("rotate-ccw")
            .setTooltip("Reset to default")
            .onClick(() => {
              s[key] = DEFAULT_SETTINGS[key];
              comp?.setValue(DEFAULT_SETTINGS[key]);
              this.plugin.changed(kind);
            })
        );
    };
    return { name, desc, build };
  }

  private toggle(name: string, desc: string, key: BoolKey, kind: ChangeKind = "style"): SettingRow {
    const build = (setting: Setting): void => {
      const s = this.plugin.settings;
      setting.addToggle((t) => {
        this.showCurrent.set(key, () => void t.setValue(s[key]));
        t.setValue(s[key]).onChange((v) => {
          s[key] = v;
          this.plugin.changed(kind);
        });
      });
    };
    return { name, desc, build };
  }

  private sections(): SettingSection[] {
    return [
      {
        heading: "Background",
        rows: [
          this.toggle(
            "Use Obsidian theme background",
            "On: ignore the color sliders below and follow the current theme.",
            "useThemeBackground"
          ),
          this.slider("Hue", "Background color (0–360).", "bgHue", 0, 360, 1),
          this.slider("Saturation", "0 = grey, 100 = vivid.", "bgSat", 0, 100, 1),
          this.slider("Lightness (edges)", "Brightness at the screen edges.", "bgLight", 0, 100, 1),
          this.slider("Center glow", "How much brighter the center is than the edges.", "bgGlow", 0, 30, 1),
        ],
      },
      {
        heading: "Nodes",
        rows: [
          this.slider("Node size", "Overall size multiplier.", "nodeSize", 0.3, 3, 0.05, "layout"),
          this.slider("Size by link count", "How much more links enlarge a node. 0 = all equal.", "nodeSizeByLinks", 0, 4, 0.1, "layout"),
          this.slider("Node hue", "Starting color (0–360).", "nodeHue", 0, 360, 1),
          this.slider("Hue spread", "Different top-level folders get colors within this range. 0 = one color.", "nodeHueRange", 0, 360, 1),
          this.slider("Node saturation", "", "nodeSat", 0, 100, 1),
          this.slider("Node lightness", "", "nodeLight", 20, 95, 1),
          this.slider("Glow size", "0 = no glow.", "glowSize", 0, 3, 0.05),
          this.slider("Glow opacity", "", "glowOpacity", 0, 1, 0.01),
          this.slider("Dim unrelated nodes", "How much other nodes fade while hovering.", "dimOthers", 0, 1, 0.01),
        ],
      },
      {
        heading: "Links (not hovered)",
        rows: [
          this.slider("Link hue", "", "edgeHue", 0, 360, 1),
          this.slider("Link saturation", "", "edgeSat", 0, 100, 1),
          this.slider("Link opacity", "0 = hidden until hover.", "idleEdgeOpacity", 0, 0.5, 0.01),
          this.slider("Link width", "", "idleEdgeWidth", 0, 3, 0.05),
        ],
      },
      {
        heading: "Hover rays",
        rows: [
          this.slider("Ray width", "0 = pulses only.", "rayWidth", 0, 4, 0.1),
          this.slider("Ray opacity", "", "rayOpacity", 0, 1, 0.01),
          this.slider("Ray curvature", "0 = straight lines.", "rayCurve", 0, 1, 0.01),
          this.slider("Accent ratio", "Share of rays drawn in the accent color.", "accentRatio", 0, 1, 0.01),
          this.slider("Accent hue", "Color of accent rays and pulses (default orange).", "accentHue", 0, 360, 1),
          this.slider("Hovered node bloom", "Glow around the hovered node. 0 = off.", "focusBloom", 0, 3, 0.05),
        ],
      },
      {
        heading: "Light pulses",
        rows: [
          this.slider("Pulse speed", "", "pulseSpeed", 0.1, 4, 0.1),
          this.slider("Pulses per link", "0 = none.", "pulsesPerLink", 0, 5, 1),
          this.slider("Pulse size", "In pixels.", "pulseSize", 0, 40, 1),
          this.slider("Pulse trail", "Length of the fading tail.", "pulseTrail", 0, 10, 1),
          this.slider("Pulse hue", "Color of the regular pulses.", "pulseHue", 0, 360, 1),
        ],
      },
      {
        heading: "Layout",
        rows: [
          this.slider("Link distance", "Preferred length of a link.", "linkDistance", 10, 200, 1, "physics"),
          this.slider("Repel force", "How strongly nodes push each other away.", "repelForce", 5, 400, 1, "physics"),
          this.slider("Center pull", "How strongly nodes are pulled to the center.", "centerForce", 0, 0.2, 0.005, "physics"),
        ],
      },
      {
        heading: "Behavior",
        rows: [
          this.toggle(
            "Show info panel",
            "Title, link count, tags and an excerpt next to the hovered note.",
            "showPanel"
          ),
          this.toggle("Show notes without links", "", "includeOrphans", "rebuild"),
          {
            name: "Reset all to defaults",
            desc: "",
            build: (setting) => {
              setting.addButton((b) => {
                b.setButtonText("Reset").onClick(() => {
                  Object.assign(this.plugin.settings, DEFAULT_SETTINGS);
                  this.plugin.changed("rebuild");
                  this.refresh();
                });
                b.buttonEl.addClass("mod-warning");
              });
            },
          },
        ],
      },
    ];
  }

  /** Obsidian 1.13 and later: also makes the settings searchable. */
  getSettingDefinitions(): SettingDefinitionItem[] {
    return this.sections().map((section) => ({
      type: "group" as const,
      heading: section.heading,
      items: section.rows.map((row) => ({
        name: row.name,
        desc: row.desc,
        render: (setting: Setting) => row.build(setting),
      })),
    }));
  }

  /** Obsidian before 1.13. */
  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    for (const section of this.sections()) {
      new Setting(containerEl).setName(section.heading).setHeading();
      for (const row of section.rows) {
        row.build(new Setting(containerEl).setName(row.name).setDesc(row.desc));
      }
    }
  }

  /** Show the current settings in the controls that are already on screen. */
  private refresh(): void {
    for (const show of this.showCurrent.values()) show();
  }
}
