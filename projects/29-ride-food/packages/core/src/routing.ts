// Shortest paths on a road graph by travel time. A* uses straight-line distance at the fastest speed on the graph as
// its heuristic, which never overestimates (an edge is never shorter than the straight line between its ends), so it
// returns the same cost as Dijkstra while expanding far fewer nodes. Dijkstra stays here as the reference the tests
// compare A* against.
import { haversineM } from "./geo.js";

export interface RoadNode {
  id: number;
  lat: number;
  lng: number;
}

export interface RoadEdge {
  to: number;
  /** Metres, never shorter than the straight line between the two nodes. */
  lengthM: number;
  speedKmh: number;
}

export interface RoadGraph {
  nodes: RoadNode[];
  /** adj[i] = edges leaving node i (one-way streets appear in one direction only). */
  adj: RoadEdge[][];
  /** Fastest speed on any edge, for the A* heuristic. */
  maxSpeedKmh: number;
}

export interface PathResult {
  nodes: number[];
  distanceM: number;
  /** Seconds, not rounded. */
  durationS: number;
  /** Nodes taken off the open set (for comparing A* with Dijkstra). */
  expanded: number;
}

export const edgeSeconds = (e: RoadEdge): number => e.lengthM / (e.speedKmh / 3.6);

/** Binary min-heap of (priority, node). Stale entries are skipped by the caller (lazy deletion). */
export class MinHeap {
  private readonly pri: number[] = [];
  private readonly val: number[] = [];

  get size(): number {
    return this.pri.length;
  }

  push(priority: number, value: number): void {
    this.pri.push(priority);
    this.val.push(value);
    let i = this.pri.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.pri[p]! <= this.pri[i]!) break;
      this.swap(i, p);
      i = p;
    }
  }

  pop(): [number, number] | undefined {
    if (this.pri.length === 0) return undefined;
    const top: [number, number] = [this.pri[0]!, this.val[0]!];
    const lastP = this.pri.pop()!;
    const lastV = this.val.pop()!;
    if (this.pri.length > 0) {
      this.pri[0] = lastP;
      this.val[0] = lastV;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < this.pri.length && this.pri[l]! < this.pri[m]!) m = l;
        if (r < this.pri.length && this.pri[r]! < this.pri[m]!) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    [this.pri[a], this.pri[b]] = [this.pri[b]!, this.pri[a]!];
    [this.val[a], this.val[b]] = [this.val[b]!, this.val[a]!];
  }
}

function search(g: RoadGraph, from: number, to: number, heuristic: (n: number) => number): PathResult | null {
  if (!g.nodes[from] || !g.nodes[to]) throw new RangeError(`unknown node ${g.nodes[from] ? to : from}`);
  const n = g.nodes.length;
  const best = new Float64Array(n).fill(Infinity);
  const dist = new Float64Array(n);
  const prev = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const open = new MinHeap();
  best[from] = 0;
  open.push(heuristic(from), from);
  let expanded = 0;
  while (open.size > 0) {
    const [, u] = open.pop()!;
    if (closed[u]) continue;
    closed[u] = 1;
    expanded++;
    if (u === to) {
      const nodes: number[] = [];
      for (let v = to; v !== -1; v = prev[v]!) nodes.push(v);
      nodes.reverse();
      return { nodes, distanceM: dist[to]!, durationS: best[to]!, expanded };
    }
    for (const e of g.adj[u]!) {
      if (closed[e.to]) continue;
      const cost = best[u]! + edgeSeconds(e);
      if (cost < best[e.to]!) {
        best[e.to] = cost;
        dist[e.to] = dist[u]! + e.lengthM;
        prev[e.to] = u;
        open.push(cost + heuristic(e.to), e.to);
      }
    }
  }
  return null;
}

export function dijkstra(g: RoadGraph, from: number, to: number): PathResult | null {
  return search(g, from, to, () => 0);
}

export function aStar(g: RoadGraph, from: number, to: number): PathResult | null {
  const target = g.nodes[to];
  if (!target) throw new RangeError(`unknown node ${to}`);
  const mps = g.maxSpeedKmh / 3.6;
  return search(g, from, to, (i) => haversineM(g.nodes[i]!.lat, g.nodes[i]!.lng, target.lat, target.lng) / mps);
}

/** Every node reachable from `start` following edge directions. */
export function reachable(g: RoadGraph, start: number, reverse = false): Set<number> {
  const adj = reverse ? reversedAdjacency(g) : g.adj.map((es) => es.map((e) => e.to));
  const seen = new Set([start]);
  const stack = [start];
  while (stack.length > 0) {
    const u = stack.pop()!;
    for (const v of adj[u]!) {
      if (!seen.has(v)) {
        seen.add(v);
        stack.push(v);
      }
    }
  }
  return seen;
}

function reversedAdjacency(g: RoadGraph): number[][] {
  const out: number[][] = g.nodes.map(() => []);
  g.adj.forEach((es, u) => es.forEach((e) => out[e.to]!.push(u)));
  return out;
}

/** True when every node can reach every other node (one-way streets included). */
export function stronglyConnected(g: RoadGraph): boolean {
  if (g.nodes.length === 0) return true;
  return reachable(g, 0).size === g.nodes.length && reachable(g, 0, true).size === g.nodes.length;
}
