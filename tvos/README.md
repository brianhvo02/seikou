# Seikō on Apple TV

The Apple TV app, in progress. SwiftUI draws the screens; the site's own TypeScript decides what they show.

## Layout

- `js/`: TypeScript that runs in the app's script engine: the contract (`view-state.ts`), the screens, and the player
  (`playback.ts`) on the app's natives (`engine-host.ts`), joined by `makeApp` (`app.ts`). `main.ts` is the script the
  app runs, `java.ts` the one it runs for a disc's Java menus, on a thread of its own. `shims.js` goes before each: the
  browser APIs a bare JavaScriptCore context lacks.
- `app/`: the Swift app. `Sources/ScriptHost.swift` runs the script, `Sources/Player/` is the native side of the player,
  and `Sources/Generated/` is written by a tool and committed.
- `tools/`: the folder's own tools.

## Building and running

You need Xcode with the tvOS simulator and `xcodegen` (`brew install xcodegen`). From the repository's root:

```sh
sh tvos/build-js.sh
(cd tvos/app && xcodegen generate)
xcodebuild -project tvos/app/Seikou.xcodeproj -scheme Seikou -sdk appletvsimulator -configuration Debug -derivedDataPath tvos/app/build/dd build
xcrun simctl boot "Apple TV 4K (4th generation)"
xcrun simctl install booted tvos/app/build/dd/Build/Products/Debug-appletvsimulator/Seikou.app
xcrun simctl launch --console booted dev.seikou.tv
```

The Xcode project is generated and not committed: run `xcodegen generate` again after adding a file. `build-js.sh` takes
the address pairing codes are looked up at from `VITE_RENDEZVOUS_URL`, as the site's build does, and uses the public
site's without it. A build for a television needs your team in `tvos/app/build/Team.xcconfig`, which is not committed:
`DEVELOPMENT_TEAM = <team id>`.

The console names each screen as it comes up (`screen library`). It never shows an address, a token or a pairing code.
End a running copy (`xcrun simctl terminate booted dev.seikou.tv`) before launching again.

### With a NAS

`tools/standin.ts` starts the browser tests' made-up NAS (`npm run server:build` first) and prints the launch arguments
that pair with it, the code good for one launch; the pairing stays until the app is removed. Stop it with Ctrl-C.

```sh
npx tsx tvos/tools/standin.ts
xcrun simctl launch --console booted dev.seikou.tv --nas http://127.0.0.1:4192/api/ --code <code>
```

It uses the ports of the browser tests, so only one checkout can run either at a time. Its titles appear a few seconds
after it starts. Only a debug build reaches it, as only that allows plain HTTP, and only to the local network.

### Tests

`npx vitest run --project tvos` runs the script's tests, among them the built `main.js` in a bare context. The Swift
tests run in a simulator:

```sh
xcodebuild test -project tvos/app/Seikou.xcodeproj -scheme Seikou -destination 'platform=tvOS Simulator,name=Apple TV 4K (4th generation)'
```

## The contract

A **view state** is plain JSON saying what a screen shows, with strings already worded and lists already ordered; its
`screen` property names the screen. An **action** goes back to say what the viewer did, named by its `do` property. Both
are typed once, in `js/view-state.ts`.

Both sides are tested on the samples in `js/fixtures/view-states.ts`, which the same tool writes to
`app/Tests/view-states.json` for the Swift tests. A new property needs a value there.

The Swift `Codable` types in `app/Sources/Generated/ViewState.swift` are generated from that file and must not be edited.
After changing the contract, run:

```sh
npm run devsite:install   # once: the generator reads the contract with the TypeScript installed there
npm run tvos:states
```

`npm run tvos:states -- --check` writes nothing and fails when a written file is out of date; the unit tests run it
(`npx vitest run --project tvos`).
