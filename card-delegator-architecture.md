# Event-driven card delegator

Target architecture sketch. Cards become stored objects with their own lifecycle. When something happens, a signal pings a small delegator process, the delegator pulls context, a decision model makes the call, and a card is created, updated, or dropped.

## Architecture

```mermaid
flowchart LR
    subgraph SRC["Signal sources"]
        direction TB
        OC["OpenChamber backend<br/>OpenCode event stream<br/>(session ended, went idle, errored)"]
        U["UI actions<br/>(promote, pin, dismiss)"]
        X["External pings<br/>(CI, cron, other tools)"]
    end

    subgraph DEL["Card delegator, one small process"]
        direction TB
        IN["Signal endpoint<br/>normalize, dedupe, cooldown"]
        PK["Context packer"]
        RT["Decision router<br/>picks model per signal type"]
        LLM["Decision model<br/>OpenRouter or OpenAI, swappable"]
        EX["Action executor"]
        IN --> PK --> RT --> LLM --> EX
    end

    subgraph CARD["Card domain"]
        direction TB
        ST[("Card store<br/>cards own their lifecycle")]
        EV["Card events<br/>created, updated, completed"]
    end

    UI["OpenChamber UI"]

    OC -- "push" --> IN
    U -- "push" --> IN
    X -- "push" --> IN
    PK -. "pull session brief" .-> OC
    PK -. "pull sibling cards" .-> ST
    EX -- "write" --> ST
    ST --> EV
    EV -. "card events are signals too" .-> IN
    UI -- "read" --> ST
```

## One ping, end to end

```mermaid
sequenceDiagram
    participant SRC as OpenCode events
    participant DEL as Card delegator
    participant LLM as Decision model
    participant ST as Card store

    SRC->>DEL: push, session went idle
    DEL->>SRC: pull session brief (summary, touched files, outcome)
    DEL->>ST: pull sibling cards
    DEL->>LLM: decide(signal, context pack)
    LLM-->>DEL: verdict, create one card / merge into an existing one / ignore
    DEL->>ST: card created, sourceSessionIds: [s1, s2]
    Note over ST: card runs on its own lifecycle from here
    ST--)DEL: later, card.completed can start the next decision
```

## What makes this event driven

- Triggers push. The OpenChamber backend already terminates the OpenCode event stream for the UI, so a session ending is known the moment it happens. A small relay in the server pings the delegator over HTTP, the same way an external webhook would. Nothing polls.
- Context is pulled at decision time. The packer reads a session brief and sibling cards when a signal arrives, so decisions use current state. The card stores a short snapshot of what it knew at creation and references for everything else.
- The decision model is a slot. The router picks a provider per signal type. Cheap classification signals can use a fast model, session-end synthesis can use a stronger one. OpenRouter and OpenAI both fit behind one decide call.
- Cards are decoupled from sessions. A card has its own id, status and event history. Sessions appear as weak references in `sourceSessionIds`, many to many. A session ending neither owns nor kills the card, and deleting a session leaves the card standing.
- The loop closes. Card events feed back in as signals, so card A completing can trigger a decision about card B.

## Rough mapping to the codebase

Target state, the current code does not have this. Today cards live in the multirun UI as objects tied to a run.

- Event fan-out belongs in `packages/web` server code, next to where it already consumes the OpenCode event stream.
- The delegator is a new runtime module with one HTTP endpoint.
- The card store is a new per-data-dir module, the pattern `archive-store.js` already uses.
- The UI reads cards through `RuntimeAPIs` like any other OpenChamber-owned data.

## Open choices

- The exact decision model. You mentioned one on OpenRouter and I could not decode the name from "Jeff JEV". The slot takes anything that answers one prompt with a structured verdict, so pin the model later and nothing else moves.
- Where dedupe and cooldown state lives. In-process is fine to start, and it becomes a store concern if the delegator restarts often.
- Which signals ship first. Session ended is the obvious one. UI actions and external pings can wait.
