# Yjs collaboration experiment

Test whether Inkstone can merge concurrent Markdown edits while reducing its shipped code. The experiment uses CodeMirror 6, Yjs 13, and one Cloudflare Durable Object per note.

The [`y-partyserver` patch](partyserver.patch) uses a package-specific npm peer override for Workers types v5. The [`@alexandernygard/collab` patch](collab.patch) resolves against v5 without an override. Apply one patch at a time to `d4d7cb8866eda09e12fcd866ce47547246d76df6`.

Both prototypes reduced latency between independent Chrome sessions and reduced the edit payload size. Both increased project source and compressed JavaScript. The branch stores the patches for comparison and leaves the application on the current sync path. The prototypes exercise document sync and Durable Object storage. Integration with D1 write-back, search indexes, MCP edits, and version restores remains open.

## Results

- [Browser benchmark](benchmark-summary.json) lists the minimum, median, and maximum for each five-trial group. The tuned runs set the baseline autosave delay to 200 ms. Payload counts exclude protocol overhead.
- [Production bundle sizes](bundle-sizes.json) records bytes for the Worker and all client JavaScript. The client gzip total adds the compressed size of each JavaScript file.
- Both prototypes merged concurrent browser edits and recovered identical Markdown after a local Worker restart. The `@alexandernygard/collab` prototype passed 367 existing unit tests and both the default and KV production builds.

## Reproduce locally

Use Node 24.15 or later within Node 24, npm, and Google Chrome. Run the following commands from the experiment branch. Set `probe_patch` to either `partyserver.patch` or `collab.patch`.

```sh
experiment_root="$(pwd)"
experiment_files="$experiment_root/experiments/yjs-collaboration"
experiment_scratch="$(mktemp -d)"
baseline_revision=d4d7cb8866eda09e12fcd866ce47547246d76df6
probe_patch=partyserver.patch

git worktree add --detach "$experiment_scratch/baseline" "$baseline_revision"
git worktree add --detach "$experiment_scratch/candidate" "$baseline_revision"
git -C "$experiment_scratch/candidate" apply "$experiment_files/$probe_patch"

(cd "$experiment_scratch/baseline" && npm ci && npm run build)
(cd "$experiment_scratch/candidate" && npm ci && npm run build)
npm install --prefix .tests/yjs-driver --no-save playwright-core@1.66.1
printf '%s\n' "$experiment_scratch"
```

Run each Worker in a separate terminal. Set `experiment_scratch` to the printed path in both terminals.

```sh
cd "$experiment_scratch/baseline"
./node_modules/.bin/wrangler dev --local --config dist/inkstone/wrangler.json \
  --ip 127.0.0.1 --port 17527 --inspector-port 17547 --persist-to .tests/yjs-state
```

```sh
cd "$experiment_scratch/candidate"
./node_modules/.bin/wrangler dev --local --config dist/inkstone/wrangler.json \
  --ip 127.0.0.1 --port 17528 --inspector-port 17548 --persist-to .tests/yjs-state
```

Return to the experiment checkout. Use `CLIENT_SEED=1` for `collab.patch`. The benchmark creates fixture notes with a disposable account. Reuse the same fixture password if you rerun against existing test storage.

```sh
cd "$experiment_root"
if [ -z "${INKSTONE_BENCH_PASSWORD:-}" ]; then
  export INKSTONE_BENCH_PASSWORD="$(node -p "require('node:crypto').randomUUID()")"
fi
CLIENT_SEED=0 AUTOSAVE_DELAY=200 node "$experiment_files/browser-comparison.mjs"
node "$experiment_files/compare-bundles.mjs" \
  "$experiment_scratch/baseline/dist" "$experiment_scratch/candidate/dist"
```

Set `AUTOSAVE_DELAY=500` to repeat the comparison at the factory default delay.

Restart the candidate Worker with the same storage directory, then compare the recovered Markdown to the benchmark result.

```sh
node "$experiment_files/verify-cold.mjs" 17528 .tests/yjs-browser-comparison.json
```
