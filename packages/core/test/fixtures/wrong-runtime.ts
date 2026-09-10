/**
 * Run a shipped entry point on a runtime it must refuse, and watch whether the
 * store gets loaded on the way.
 *
 *   bun wrong-runtime.ts <entry .js> <none | version> [args…]
 *
 * A process cannot un-Bun itself, so this is how the wrong runtime is
 * simulated: `process.versions.bun` is deleted (or set to an old version)
 * before the entry is imported, which is exactly what the entry reads. It is
 * the same object the entry sees, so nothing about the check is stubbed —
 * only the answer it gets.
 *
 * The Bun plugin is the other half, and the one that proves the ordering the
 * runtime ruling requires: it intercepts the load of `@ork/core`'s root entry
 * (the store, its `node:` dependencies, and in time `bun:sqlite`) and prints a
 * marker. A run that prints the install guidance and never prints
 * CORE_LOADED is a run where the guidance came first. Passing a version the
 * preflight accepts is the control: then the marker must appear, which is what
 * makes its absence mean something.
 */
declare const Bun: {
  plugin(plugin: { name: string; setup(build: unknown): void }): void;
  file(path: string): { text(): Promise<string> };
};

const [entry, pretend, ...rest] = process.argv.slice(2);
if (entry === undefined || pretend === undefined) {
  process.stderr.write('usage: wrong-runtime.ts <entry> <none|version> [args…]\n');
  process.exit(2);
}

Bun.plugin({
  name: 'ork-core-load-probe',
  setup(build) {
    (build as { onLoad(o: unknown, f: (a: { path: string }) => unknown): void }).onLoad(
      { filter: /(core|daemon|cli)\/dist\/(index|server|store|cli)\.js$/ },
      async (args) => {
        process.stdout.write(`CORE_LOADED ${args.path}\n`);
        return { contents: await Bun.file(args.path).text(), loader: 'js' };
      },
    );
  },
});

if (pretend === 'none') {
  delete (process.versions as Record<string, unknown>).bun;
} else {
  Object.defineProperty(process.versions, 'bun', { value: pretend, configurable: true });
}

// argv[1] is the harness; the entry has to see itself there, the way the shim
// and the chassis invoke it.
process.argv = [process.argv[0] as string, entry, ...rest];

await import(entry);
