import type { Settings } from '../config.js';

/** What a graph gets when `fsa run` starts it. */
export interface GraphContext {
  settings: Settings;
  /** The profile's settings directory (holds models.json). */
  configDir: string;
  print: (line: string) => void;
}

/** A pipeline graph `fsa run <name>` can start. Graphs register here as they are built. */
export interface GraphEntry {
  description: string;
  run: (args: string[], ctx: GraphContext) => Promise<number>;
}

export async function run(
  name: string | undefined,
  args: string[],
  ctx: GraphContext,
  graphs: Record<string, GraphEntry>,
): Promise<number> {
  const names = Object.keys(graphs);
  if (!name || !graphs[name]) {
    if (name) ctx.print(`Unknown graph "${name}".`);
    ctx.print(names.length ? `Graphs:\n${names.map((n) => `  ${n}  ${graphs[n]!.description}`).join('\n')}` : 'No graphs are available yet.');
    return name ? 1 : 0;
  }
  return graphs[name]!.run(args, ctx);
}
