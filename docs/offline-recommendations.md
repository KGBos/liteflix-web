# Offline recommendations

The beta is off until you import an index in **Settings → Offline
recommendations**. Open Home on the account you want to use, then select
**Export cached titles** in Settings. A new export is a snapshot of recent
and top-rated movie and series metadata already loaded on that account. It
includes title, overview, genres and opaque item IDs. It leaves out artwork,
paths, playback data, access tokens, watch history and personal preferences.
If neither shelf has a usable recent cache entry, the export skips the job.

The worker computes similarities separately. Return only
`recommendation-index.json` to the same browser profile through Settings.
The existing Home responses still decide which titles that account can see.
The browser ranks those titles using its existing played and favorite shelves.
On a detail page it reorders only the Movie or Series results from the
existing More Like This request. Ranked cards display text, avoiding additional
artwork requests. Clicking a card opens the normal details page. The player
and its normal requests are unchanged.

The beta covers titles from the existing shelves, so coverage is intentionally
smaller than the full library. The index expires seven days after the metadata
snapshot. An unavailable or unrecognized index leaves the regular shelves
and detail page in place.

## Run the worker

Use a disposable, isolated Linux container. Stage BGE-M3 and a Python 3.13
image containing `torch==2.9.1` and `transformers==4.57.6` outside the worker.
Use the [BAAI model snapshot](https://huggingface.co/BAAI/bge-m3/tree/5617a9f61b028005a4858fdac845db406aefb181)
with `config.json`, `tokenizer.json`, `tokenizer_config.json`,
`special_tokens_map.json` and `pytorch_model.bin` in a dedicated directory.
The worker loads from these local files, disables remote code and loads
weights only. The model and dependencies are provisioned separately from
LiteFlix and never downloaded by the feature.

Create three dedicated directories for the model, input and output. Place
the exported metadata in the input directory using its original filename.
Use an already present image such as `liteflix-bge-local` and give the invoking
user write access to the empty output directory. Run from the checkout root.

```bash
docker run --rm --pull=never --network=none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --user "$(id -u):$(id -g)" \
  --tmpfs /tmp:rw,noexec,nosuid,size=128m -e HF_HOME=/tmp/hf -e OMP_NUM_THREADS=2 \
  --mount "type=bind,source=$PWD/recommendations,target=/worker,readonly" \
  --mount "type=bind,source=$MODEL_DIR,target=/model,readonly" \
  --mount "type=bind,source=$INPUT_DIR,target=/input,readonly" \
  --mount "type=bind,source=$OUTPUT_DIR,target=/output" \
  --entrypoint python liteflix-bge-local -B /worker/worker.py \
  --model-dir /model --input-dir /input --output-dir /output
```

Use dedicated staging directories without a media mount, container socket,
symlinks or other host data. CPU mode is the default. Where CUDA is already
available to an isolated container, expose the GPU and add `--cuda` after the
worker arguments. The worker falls back to CPU if CUDA is unavailable or
fails. Run one worker at a time per output directory. Use the same output
directory for subsequent exports from the same browser profile so only
changed titles are embedded. The state and index contain vectors or opaque
IDs and similarities, so keep both local. The finished index works while
the worker is stopped.

## Verify and roll back

```bash
npm test
npm run build
npm run test:browser
python3 -B -m unittest discover -s recommendations
```

Run the optional real-model check in the isolated environment with the staged
model available. It verifies related-title ranking and both unchanged and
changed-only updates using generated text.

```bash
LITEFLIX_BGE_MODEL_DIR=/model python3 -B -m unittest discover -s recommendations
```

Select **Disable recommendations** for immediate rollback. Signing out or
switching users also clears the local upload and its scope with the existing
device session cleanup. Remove the staged export and worker output when you
no longer need them.

## Apollo updates

The three app hooks are in `Home.tsx`, `ItemDetail.tsx` and `Settings.tsx`.
The engine and browser helpers live in their own directories. CI adds the
worker unit-test command to the existing workflow. The Direct Play comparison
asserts the same playback contract on the candidate and its base now that
Direct Play priority has landed on main. Preserve the upstream
history when updating. If these hooks conflict, retain Apollo's route and
query behavior and reapply the small component calls against the updated
query results. Verify that the recommendation rows still consume queries
that the existing routes already make.
