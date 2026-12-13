# Corresponding sources and rebuilding

The original corresponding-source bundle is stored at:

[`public/get-consensus/sources/get-consensus-wasm-source.tar.gz`](../public/get-consensus/sources/get-consensus-wasm-source.tar.gz)

SHA-256: `614abf308d1bd1450ffbb3eb910bfc1a7e6af74774ca129fd7faedbf5c9644fa` (69,797,999 bytes). `npm run check:package` verifies this archive and all shipped tool binaries.

The archive has a `get-consensus/` root. It includes pinned upstream source downloads, NCBI BLAST source, the VarScan source JAR, patches, original JavaScript driver code, build scripts, license notices, provenance records, and tests. NAP's browser changes are in `public/`. To reproduce the current BLAST binaries, apply the separate [SIMD build patch](../public/get-consensus/sources/blast-simd.patch) using the instructions below.

## Rebuild in a separate directory

The commands below operate on the extracted standalone tool-build project. They are not NAP root package commands. Linux or Ubuntu WSL is required, with Bash, make, GCC/G++, Python 3, curl, Git, Node.js, and Emscripten 3.1.64. The original build scripts can install their pinned SDK when one is not supplied. Rebuilding requires substantial time and disk space and may download build dependencies.

From the NAP root, extract into the ignored `build/` directory:

```bash
mkdir -p build/corresponding-sources
tar -xzf public/get-consensus/sources/get-consensus-wasm-source.tar.gz -C build/corresponding-sources
cd build/corresponding-sources/get-consensus
npm run build:wasm
```

Read the extracted README for `GET_CONSENSUS_EMSDK`, `WSL_DISTRO`, compiler prerequisites, source checksums and patch details. On Windows, extraction with `tar` and Node wrappers is supported by that project, but actual compilation runs in WSL. A Linux filesystem is recommended for compilation output.

## Rebuild the BLAST pair with SIMD and link-time optimization

Use a fresh extraction so that make cannot reuse scalar object files. From NAP's root on Linux or WSL, run the following commands. The build produces both `blastn` and `makeblastdb` in the extracted project's `public/wasm/` directory. It leaves the distribution in NAP unchanged.

```bash
nap="$PWD"
work=$(mktemp -d "$HOME/nap-blast.XXXXXXXX")
tar -xzf "$nap/public/get-consensus/sources/get-consensus-wasm-source.tar.gz" -C "$work"
cd "$work/get-consensus"
patch -p1 < "$nap/public/get-consensus/sources/blast-simd.patch"
JOBS=8 bash scripts/blast/build-wasm.sh
```

The patch adds `-O3 -msimd128 -flto` to SQLite and to the Emscripten compile and link commands after configuration. It also fixes a portability patch that was skipped when the replacement text already occurred elsewhere in a file. The makeblastdb link resolves `htons` and `ntohs` before LTO. The standalone BLAST build skips the archive's packaging step, which requires the other tools to have been built too.

Use Emscripten 3.1.64. Set `GET_CONSENSUS_EMSDK` to an activated SDK directory to use a local installation. The bundled datatool generator runs on Linux x86-64. On ARM64, set `NAP_DATATOOL` to the absolute path of an executable wrapper for datatool 2.25.0, for example one that uses QEMU with an x86-64 Linux sysroot. This wrapper runs only during the build.

## Updating NAP after a rebuild

Do not copy the extracted project's old UI over NAP. Copy tool assets only:

1. Copy `blastn.mjs`, `blastn.wasm`, `makeblastdb.mjs`, and `makeblastdb.wasm` from the extracted project's `public/wasm/` into NAP's `public/shared/wasm/`.
2. Copy the other generated `.mjs` / `.wasm` tool files and `vsearch.worker.mjs` into `public/get-consensus/wasm/`.
3. Retain/update both complete notice files and the corresponding-source archive when sources or patches change.
4. Recompute the four shared BLAST entries and the build patch checksum in `public/shared/wasm/manifest.json`. In the consensus manifest, keep local tools under `files`, the four BLAST entries under `sharedFiles` with `../../shared/wasm/` paths, and the archive checksum under `source`.
5. Run `node scripts/patch-vsearch-runtime.mjs` to apply the VSEARCH mailbox compatibility fix and update its checksum. The pinned Emscripten runtime otherwise retains an infinite `Atomics.waitAsync` listener after shutdown ([upstream issue](https://github.com/emscripten-core/emscripten/issues/20920)). The patch uses its existing `postMessage` fallback and leaves the native binary unchanged; review/remove it when upgrading to an Emscripten release containing the upstream fix.
6. Run `npm test` from the NAP root before distributing updated assets.

The existing source-build tests are included in the archive. NAP's own integration tests check the combined application with its shipped binaries.
