import type { Settings } from '../config.js';

/** A pipeline graph `fsa run <name>` can start. Graphs register here as they are built. */
export interface GraphEntry {
  description: string;
  run: (args: string[], settings: Settings, print: (line: string) => void) => Promise<number>;
}

export const GRAPHS: Record<string, GraphEntry> = {};

export async function run(
  name: string | undefined,
  args: string[],
  settings: Settings,
  print: (line: string) => void,
  graphs: Record<string, GraphEntry> = GRAPHS,
): Promise<number> {
  const names = Object.keys(graphs);
  if (!name || !graphs[name]) {
    if (name) print(`Unknown graph "${name}".`);
    print(names.length ? `Graphs: ${names.join(', ')}` : 'No graphs are available yet.');
    return name ? 1 : 0;
  }
  return graphs[name].run(args, settings, print);
}
