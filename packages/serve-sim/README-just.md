# Working on this fork

Every task lives in the `justfile` at the repo root. Run `just` on its own for the full list. What the fork adds, and how it stays mergeable with upstream, is in [FORK.md](./FORK.md).

## Getting current and running

```sh
just sync        # add the `upstream` remote if missing, fetch, fast-forward main
just install     # bun install, leaving bun.lock as upstream ships it
just build       # CLI + preview bundle + Swift native module (first run: a few minutes)
just serve 3399  # serve the booted simulator at http://localhost:3399
```

`just stop` ends a running instance, and waits for it to actually be gone, so a `just serve` typed straight after finds the port free. `just up` builds and serves in one go, and `just update` merges an updated main into the current branch (see [FORK.md](./FORK.md#taking-upstreams-changes) for why a merge, and what to run after it).

`just sync` merges with `--ff-only`, so a fork main that has grown its own commits fails loudly instead of collecting a silent merge commit.

### The codec argument

`serve` and `up` take the stream codec second and default it to `mjpeg`, because the hardware H.264 encoder fails on this machine and buries the log under `error encoding frame: encodingFailed`. Nothing breaks when it does, since the browser falls back to JPEG on its own, but asking for JPEG up front keeps the log readable. `just serve 3399 auto` tries H.264 again.

Only a page that asks for the H.264 stream can produce those errors: with no browser attached there are none either way. So a tab left open against an earlier run keeps them coming until it is reloaded.

## Apps on the simulator

serve-sim streams whatever runs on the simulator, so putting an app in the preview means installing it there:

```sh
just app ~/path/to/App.app              # install and launch a ready build
just app ~/path/to/flutter-project      # build it for the simulator first, then the same
just app-run ~/path/to/flutter-project  # flutter run with hot reload (r, R, q), in the foreground
just app-fresh ~/path/to/flutter-project  # delete the app and its data, then as `app`: a first install
```

`app-fresh` deletes the app only once the build has succeeded, so a broken build leaves the installed one alone. The keychain survives it, as it survives a reinstall on a device, so whatever the app keeps there (an id, a quota) is still around on first launch.

A Flutter project is a folder with `pubspec.yaml`, or with one in `src/`. `app` replaces any running copy, so it is also how to put a fresh build on. Every app recipe works on the booted simulator; `just device=<udid> app ...` picks another.

### Debug overrides

Flags and settings can be swapped for one session without a rebuild, for an app that reads them (the convention is below):

```sh
just launch ~/path/to/flutter-project showAdminPanel=true API_BASE_URL=https://staging.example
just launch ~/path/to/flutter-project   # no arguments: overrides gone, a clean launch
just app ~/path/to/flutter-project showAdminPanel=true      # the same after a fresh build
just app-run ~/path/to/flutter-project showAdminPanel=true  # and under flutter run
```

`launch` relaunches the installed app in about a second. The app is a project folder, a `.app` or a bundle id.

An app on the simulator can read the Mac's files, so a value can be a path on this Mac, such as an image for the app to show. A leading `~/` is expanded to the Mac's home before the value is written, since the app's own home is its container and zsh leaves a `~` after `=` alone. Desktop, Documents and Downloads are the exception: macOS guards them, and the app's read there stalls instead of failing, so a file from those folders is better copied into the app's container first.

The overrides go to `Library/Application Support/debug-overrides.env` in the app's data container, one `KEY=VALUE` per line, and the app reads that file at startup in debug builds. They hold until the next launch through `just`, so a relaunch iOS does on its own (a crash, a permission revoked in Settings) keeps them, and `R` under `flutter run` rereads them. What the app logs under `[DebugOverrides]` is echoed back after a `launch`, so a mistyped key or a value of the wrong type shows up right there:

```
[DebugOverrides] launch_paywall_enabled=nope, dailyBonusMode=enabled
[DebugOverrides] launch_paywall_enabled=nope ignored: expected true or false
```

### Shared preferences

A Flutter app's `shared_preferences` live in its container too, so its state can be read and changed from the host, with no code in the app:

```sh
just prefs ~/path/to/flutter-project                        # list them
just prefs ~/path/to/flutter-project hint.drawing_tips_seen=false
just prefs ~/path/to/flutter-project paywall.launch_last_shown_at=   # key= deletes
```

Keys are the app's own, without the `flutter.` prefix the plugin adds. A value keeps the type its key already has, so a timestamp stored as a string stays a string; a new key becomes a bool, an integer or a string by its look. The app is stopped before the write, so it cannot save its cached copy back over the change, and relaunched after.

### Your own apps

Shortcuts for your own apps go in `local.just` at the repo root, which the justfile imports when it exists. It stays out of git through `.git/info/exclude` (add `/local.just` there in a fresh clone), so personal paths never reach the public fork. Arguments are passed on with `[positional-arguments]`, so a value with spaces stays one argument:

```just
myapp_src := "~/path/to/flutter-project"

[positional-arguments]
myapp *overrides:
    @"{{ just_executable() }}" --justfile "{{ justfile() }}" device="{{ device }}" app "{{ myapp_src }}" "$@"

[positional-arguments]
myapp-launch *overrides:
    @"{{ just_executable() }}" --justfile "{{ justfile() }}" device="{{ device }}" launch "{{ myapp_src }}" "$@"
```

## Before a take

```sh
just statusbar        # 9:41, full bars, full battery, no carrier
just statusbar 14:30  # any other time
just statusbar-clear  # hand the bar back to the simulator
```

It freezes the whole bar rather than only the clock, since a carrier name or a battery ticking down mid-take dates the footage just as much as a wrong time. The override outlives the recording: it stays until cleared, or until the device reboots or is erased.

The clock comes out `09:41`, not Apple's `9:41`, and that is `simctl` rather than the device: it parses whatever `--time` is given and stores it zero-padded. `9:41`, `9:41 AM`, `9:41am`, a full ISO timestamp and a leading space all land on the same stored `09:41`, under a US locale forced on the call as much as under any other. Switching the device to 12-hour time changes the real clock but not the override, and patching the stored string in `data/Library/SpringBoard/StatusBarOverrides.archive` does not survive: SpringBoard does not read it back on restart.

## Scripted takes

A playbook is a take written down, so it can be played again: a folder holding `playbook.json` and every file it names.

```
my-reel/
  playbook.json
  before.png     put into the photo library before the take
  after.png      handed to the app (here, what its processing mock returns)
  out/           takes land here
```

The file says what to prepare and then what to do. The full reference is the comment-annotated types in `src/fork/playbook-format.ts`; a short one:

```json
{
  "version": 1,
  "device": "reel-base",
  "expect": { "language": "en", "screen": [402, 874] },
  "sameSize": ["before.png", "after.png"],
  "prepare": {
    "statusBar": "9:41",
    "photos": ["before.png"],
    "app": {
      "bundleId": "com.example.app",
      "permissions": ["photos"],
      "files": { "result": "after.png" },
      "overrides": { "mockResult": "${files.result}" },
      "prefs": { "locale": "en" }
    }
  },
  "steps": [
    { "type": "launch" },
    { "type": "wait", "until": { "id": "pick-photo" }, "timeout": 20000 },
    { "type": "tap", "target": { "id": "pick-photo" } },
    { "type": "wait", "until": { "role": "image" }, "timeout": 20000 },
    { "type": "wait", "ms": 700 },
    { "type": "tap", "target": { "role": "image", "nth": 0 } },
    { "type": "wait", "ms": 800 },
    { "type": "drag", "space": "content", "contentSize": [822, 1247], "points": [[400, 600, 0], [430, 610, 80]] },
    { "type": "tap", "target": { "label": "Done" } }
  ]
}
```

Steps are `launch` (plain, by `simctl launch`, or `"from": "home"`: the home button, page swipes until the app's icon shows, and a tap on it, so the take shows how the app was opened), `tap`, `drag`, `wait` (for `ms`, or `until` an element appears, or with `gone` leaves) and `button`. A target is an accessibility `id`, a `label` (or one line of it), a `role` with `nth` counted in reading order, a `point` on screen, or nothing for the whole screen. A drag's points carry their own time in ms, so its speed is the author's; they are fractions of the screen, fractions of the target's frame, or pixels of `content` fitted into the target as `contain` does, which is how a stroke drawn on a photo is given without knowing the device.

```sh
serve-sim play my-reel --check        # check the file, touch nothing
serve-sim play my-reel --no-record    # play on the running server's simulator
serve-sim play my-reel                # play and record: my-reel/out/take-<time>/
```

The check is strict: an unknown key, step or version, a path leaving the folder, a missing file, a time that does not rise, a point outside its space or images in `sameSize` of different sizes are all reported at once, each with its place (`steps[12].points[3]`). While playing, a target that matches nothing or more than one element stops the take and names what is on screen instead; nothing is tapped on a guess. Every stroke in a run of drags is checked before the first is drawn: one that would start on another element (a button over the canvas) stops the take with nothing drawn.

Each take is a folder laid out like a toolbar capture:

```
out/take-2026-11-24-00-37-43/
  take-2026-11-24-00-37-43.mp4               the recording
  take-2026-11-24-00-37-43-with-cursor.mp4   the one to watch: the pointer drawn throughout
  take-2026-11-24-00-37-43.index.jsonl       the recording index
  steps.jsonl     every step's span in movie seconds, for the edit
  pointer-track.json
  play.log
```

The pointer on that movie is on screen the whole take, as the mouse is on the preview page: between touches it travels to the next one (easing along a slight arc, arriving as the touch begins), and it darkens while a touch is down. Only the touches are input; the travel is drawn. A take that fails is kept too, in a folder ending in `-failed`, the finger lifted and the command exiting 1 with the step and the reason.

### A fresh simulator for every take

`serve-sim play` plays on whatever the simulator holds, so a second take starts where the first left off: the result it saved now sits in the photo library, the slider stays where it was moved. `just play` starts every take from the same place by cloning a reference simulator, preparing the clone as the playbook says (status bar, appearance, photos, permissions, the app's files copied into its container with their paths substituted into the overrides, prefs), recording the take, and deleting the clone:

```sh
just reel-base reel-base ~/path/to/flutter-project   # once: create it, set its language, install the app
just play my-reel                                    # clone, prepare, record, delete
just play my-reel --keep                             # leave the clone booted, to look at what went wrong
```

Only a shut-down simulator can be cloned, so `reel-base` shuts it down again; running it again puts a new build on it. The helper for the clone is started from `dist/`, so `just build` once first.

What the takes taught:

- The accessibility tree's order is not the screen's. The system photo picker listed a grid's third column first, which is why `nth` counts top to bottom, then left to right.
- A Flutter identifier reaches iOS only from `Semantics(container: true, identifier: ...)` around something with a label. Around a canvas or a panel it shows up nowhere, and a `Slider` reports only its thumb's frame: target such things by role, or give their coordinates.
- A wait for an element can succeed mid-animation, with the previous screen still in the tree. The pause before a tap on an element, and before a run of strokes, reads the screen again, so both act on where things settled.
- On an iOS 27 reference, a photo added last was the newest in the library and the picker showed it first, take after take. Another runtime, or a library with newer photos, may put it elsewhere: look once at where it lands, then target that cell.

## Checks

`just check` runs typecheck, lint and tests together; `just typecheck`, `just lint` and `just test` run them separately.

`just test` deliberately skips the suites that reconfigure whatever simulator is booted: they flip appearance, text size and VoiceOver, rewrite app permissions, and type into the device. Those suites skip themselves only on CI, so running the whole test directory locally mutates the simulator you are working in. `just test-all` runs them anyway when that is actually what you want.

## Drawing the cursor onto a recording

Stopping a toolbar recording renders this automatically, so a capture folder in `~/Downloads` already holds the `-with-cursor.mp4` render alongside `overlay.log` from the run. The render is written under a hidden name and moved into place when it is done, so a half-written file never shows up. The automatic pass is skipped when the server was not started from the repo, since the script would not be there to run.

`just cursor` does the same by hand, which is what you want after editing the script. With no arguments it picks the newest capture, in `~/Downloads` or, for older ones, on the Desktop:

```sh
just cursor                                          # newest capture
just cursor ~/Downloads/serve-sim-2026-11-22-14-42-09  # a specific one
```

There is nothing to tune. Both recordings carry a timestamp taken off the same clock, so where they line up is read rather than guessed.

### How it lines the two up

The movie and the pointer track do not share a zero: tracking starts when the page sends the start request, the movie at the recorder's first frame. Both instants end up on the host's clock, so the shift between them is a subtraction:

- The page asks for the recording index (`index=1` on the start), and the index places the first frame on the host's wall clock. The server writes that into the track as `movieStartedAt`.
- The server stamps when it received the start and when it answered (`startedAt`, `respondedAt`). The page takes the server's own work off its round trip and halves what is left as the trip out, which places its zero on the host's clock as well. That holds even when the page runs on another machine over the LAN, whose wall clock agrees with the host's only by accident.

```
offset    -6ms (from the timestamps, nothing estimated)
```

The native recorder writes a frame for every slot from its first frame to the stop, so the movie is the whole session and nothing is padded. Pointer movement from before the first frame is dropped.

A take recorded in landscape is stored as portrait pixels plus a rotation, which ffmpeg applies on decode. The track holds raw framebuffer points, so the overlay turns each one the same way. Upstream's limit applies: rotating mid-recording leaves the rest of the footage sideways.

### Older captures

Folders from before the merge with upstream sit on the Desktop (`20260801_0104`) and hold `recording.mov` from `simctl io recordVideo`. `just cursor` still renders them, into `recording-with-cursor.mov` as before. `simctl` wrote frames only while the screen changed, so a still stretch at either end is missing from those movies. Their timestamps say how long the session really was, and the overlay restores the gaps by holding the first and last frame, and says so:

```
padded    302ms at the head, 8692ms at the tail (the screen was still and simctl wrote nothing)
```

When a capture has no stamp to read, the fallback is to line the tails up, which is wrong by however long the screen sat still before the stop, and which is why such captures are not padded either. The log says so in capitals.
