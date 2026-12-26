# Seikō on Apple TV

The Apple TV app, in progress. SwiftUI draws the screens; the site's own TypeScript decides what they show.

## Layout

- `js/`: TypeScript that runs in the app's script engine: the contract (`view-state.ts`), the screens, and the player
  (`playback.ts`) on the app's natives (`engine-host.ts`), joined by `makeApp` (`app.ts`).
- `app/`: the Swift sources. `app/Sources/Generated/` is written by a tool and committed.
- `tools/`: the folder's own build tools.

## The contract

A **view state** is plain JSON saying what a screen shows, with strings already worded and lists already ordered; its
`screen` property names the screen. An **action** goes back to say what the viewer did, named by its `do` property. Both
are typed once, in `js/view-state.ts`.

The Swift `Codable` types in `app/Sources/Generated/ViewState.swift` are generated from that file and must not be edited.
After changing the contract, run:

```sh
npm run devsite:install   # once: the generator reads the contract with the TypeScript installed there
npm run tvos:states
```

`npm run tvos:states -- --check` writes nothing and fails when the Swift file is out of date; the unit tests run it
(`npx vitest run --project tvos`).
