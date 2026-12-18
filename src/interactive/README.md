# R Interactive architecture

R Interactive keeps R execution independent of the VS Code extension host. Each session has an agent, a runtime backend, a durable transcript, and retained assets. The editor reconnects to the agent instead of resubmitting code. See the [user guide](https://reditorsupport.github.io/vscode-R/features/r-interactive) for setup and behavior, and [CONTRIBUTING.md](../../CONTRIBUTING.md#testing-r-interactive) for validation commands.

## Component boundaries

| Component | Responsibility |
| --- | --- |
| [manager.ts](manager.ts), [notebook.ts](notebook.ts), [client.ts](client.ts) | Session selection and source bindings, VS Code windows/controllers, agent connections, transcript reconciliation, and editor actions |
| [agent.ts](agent.ts) | Editor authentication and control leases, admission and queues, execution identity/state, deduplication, replay, cached workspace policy, output limits, and event fan-out |
| [journal.ts](journal.ts), [assets.ts](assets.ts) | Durable execution records and output, asset serving/compression, and retention |
| [backend.ts](backend.ts) | Node-only `SessionBackend` contract and decoded application events; independent of VS Code and provider transports |
| [backendRegistry.ts](backendRegistry.ts), [agentMain.ts](agentMain.ts) | Fixed backend definitions, preflight/preparation, and composition of the agent with its backend |
| [launcher.ts](launcher.ts), [supervisor.ts](supervisor.ts), [nodeExecutable.ts](nodeExecutable.ts) | Agent bundle preparation, runtime selection, and independent process supervision |
| [renderer.ts](renderer.ts) | Browser-side rich output and controls; live requests return through the editor to the owning session |
| [inputFeatures.ts](inputFeatures.ts) | Automatic formatting omitted by VS Code's native Interactive input editor |

`SessionAgent` receives a backend factory. It does not import sess, arf, R-process launch helpers, or jgd wire types. Backend definitions are internal; there is no public plugin registration API.

## Input formatting

`InteractiveManager` owns the input bridge, which requests on-type formatting
and format-on-paste from VS Code's registered providers. It works independently
of the built-in language service and respects the corresponding `editor`
settings, including R language overrides. Pending replies are discarded after
the input changes, the session is replaced, or the manager is disposed. Paste
keeps native insertion behavior and separate undo steps for formatting and
insertion.

## Runtime backends

| Public provider | Backend | Frontend | Ownership |
| --- | --- | --- | --- |
| `arf` | `sess` | arf headless | Managed |
| `arf-existing` | `sess` | arf | Adopted |
| `webr` | `webr` | webR Wasm worker | Managed |

The webR provider starts a console in the agent and mounts the selected host directory
at `/project`. The shared console stages complete submissions in the Wasm filesystem
and tags each one with its execution outcome. A subsequent REPL prompt completes the
cell after delayed output has arrived. Nested prompts use the ordinary editor input
flow. The agent journals static PNGs, so the editor can reconnect to a running session
and replay its plots. [webR backend](backends/webr.ts) · [Console](../webr/console.ts)


[SessBackend](backends/sessBackend.ts) owns readiness, metadata, capabilities, and
ordered output. [SessBridge](backends/sessBridge.ts) owns authenticated sess
JSON-RPC, inspection, rich events, and requests to the editor. [Arf](backends/arf.ts)
owns launch/adoption, dispatch, interruption, and Stop; [process.ts](backends/process.ts)
handles ownership, signals, and confirmed process exit. Shared discovery/HTTP
helpers and the version check remain in [arf.ts](arf.ts), and the long-lived
connection in [arfAttach.ts](arfAttach.ts). Plain R Interactive creation is unavailable; ordinary
R terminals are unaffected, and existing agents can still be reconnected.

Existing arf sessions are listed with `arf ipc list`, run without a shell under
the extension host's environment, so the CLI decides where sessions are stored
on each platform. A custom `ARF_IPC_SESSIONS_DIR` must therefore be the same
absolute path for arf and the extension host; the default directory is not
listed as well. A failed, slow, oversized, or malformed listing is reported as
unavailable rather than as no sessions. Listed sessions are candidates: the
`session` request to each endpoint must answer for the listed PID, with the
listed start time when one is listed, and its `session_id` and PID go into the
agent config. The first attach must report the same session and PID before any
bootstrap is evaluated, and the bootstrap is evaluated on that verified attach
connection.

Managed sessions dispatch the private `sess:::interactive_execute` entry point
through arf `user_input` (send), respecting arf's visible-operation policy and
avoiding its unbounded evaluation-output capture. Console output comes from the
owned process pipes. Rich events use sess RPC and small authenticated stdout
references; the backend waits for each event before emitting subsequent stdout.
A stderr fence and the stdout completion reference ensure both output pipes are
drained before completion. Protocol writes use processx descriptor wrappers, so
R sinks, frontend styling, and forked workers cannot rewrite those frames. A
server reply timeout after execution started does not cancel R; its events still
establish completion. Other transport failures remain ambiguous without retries.

The editor registers its jdv listener with its control claim. The agent sends the
current lease's address to R over SessBridge and clears it when the lease ends
or the listener disconnects. R acknowledges each update, and the agent waits
for the current acknowledgement before writing a queued cell to arf. If R
rejects an update or does not acknowledge it in time while sess stays
connected, the cell still runs: it carries the revision of the route it
expects, and R opens no viewer from it until it has applied that revision or a
later one. Explicit viewer opens refuse a route that R has not applied. Code
outside a cell, such as input at an adopted arf console, has no such check.
Row-count hints name the listener they belong to, so the agent sends them live
to the window that owns it and never journals them. Workspace
and list-view opens, which can reach R over arf rather than the sess socket,
and explicit viewer opens wait for it as well within their start deadline, and
are dropped if control moved before they are sent. Running
cells and console input use the address R has applied when they open a viewer.
A viewer open during handoff may fall back while R is still applying the update.
The route is held in memory and synchronized on sess reconnect.

Function previews temporarily use a vscode-R notification, `view_function`.
The sess package writes the definition to a temporary `.R` file. The agent
uses the listener address to deliver the path only to the controlling window
and keeps it out of the journal. The editor opens the file directly. Once jdv
supports a generic text view for function definitions, replace the temporary
file and notification with that view and remove the agent's special handling.

The backend attaches to arf before submitting code. Before running a submission,
sess publishes an arf event carrying its ID, so the event's arf execution ID
identifies that submission; a managed `user_input` acknowledgement reports the
same ID. Interruption is an arf IPC `interrupt` for that execution ID, held until
the ID is known and dropped once sess reports completion. It is never a signal:
headless arf ends the whole session on SIGINT when R is idle, so a signal that
races with completion would end the session. sess reports the outcome; arf's
acceptance does not. Stop sends arf `shutdown` and waits for the process to exit.
A managed process is killed after a deadline, and when its IPC does not answer.
An adopted process is never signaled or killed, because it belongs to whoever
started it and its PID may have been reused: if arf rejects `shutdown`, as an
interactive arf does, Stop is refused and the session keeps running; if arf
accepts it but does not exit within the deadline, Stop reports that and the
process monitor records the exit later.

Inspection (workspace, hover/completion, and data-viewer requests) is an arf
handler `call` with an execution deadline, not a sess socket request. Under arf
the sess socket is served from idle event processing, where R interrupts are
suppressed, so a slow request there cannot be stopped; arf delivers the deadline
as an interrupt to a handler call and replies only after the handler stopped.
Managed arf starts with `--ipc-expose`, which publishes ten selectors
`vscode-r.inspect.json/<method>` from a table installed with sess
([expose-inspection.R](../../sess/inst/arf/expose-inspection.R)); startup fails
if the session does not report all of them as published. arf evaluates
that expression before the bootstrap loads sess from the private library, so the
handlers only forward to sess when called: they fail with an error until the
private sess has started, and never load a sess themselves. A handler takes the
request parameters as one JSON string, validates them in R, and returns the
result as one JSON string, decoded like a socket reply. `interactive_stop` and
`plot_latest` are not published, and nothing calls an arbitrary function by
name. Hover and completion resolve names and `$`/`@` chains without evaluating
the request text; other input is an R error, which reads as no result.

The request's `timeout` is the execution deadline, and also how long a request
may wait to start. The reply to a call that hit its deadline follows the
handler's stop, so the transport wait is longer than both. Errors keep their
cause: queue timeout (R was busy and the request never ran), execution deadline
(R interrupted it), transport timeout (the client stopped waiting and it may
still run), R error, interrupt, and an unpublished handler. Calls go through the
long-lived attach connection, so arf drops calls that have not started when it
closes, and replies need no connection per request. Requests are sent one at a
time: identical read-only requests share a call, and the number of waiting
requests is bounded, so the arf call queue shared by all clients does not fill.

An adopted arf uses calls only when `session.handler_api` is locked and lists
every selector, which its user must have published; otherwise inspection stays
on the sess socket and cannot be interrupted. The `inspectionDeadline`
capability reports which one applies. Manual interruption of a running
inspection is not offered: an interrupt request stops submitted code, and an
inspection stops at its deadline.

Adopted sessions use visible arf evaluation and return captured console output on
completion, while rich events use sess RPC. The backend waits for both completion
and the captured response. There is no subscription for arbitrary terminal console
output. Terminal task notifications and rich viewers still work. Disposal restores
sess hooks without changing frontend console callbacks or killing adopted R.

Both arf providers report notebook stdin/debugger support as unavailable: arf IPC
`user_input` submits code, rather than answering nested R prompts. Use ordinary
R terminals for `readline`, `scan`, and debugger interaction. arf IPC is
experimental; the integration requires arf 0.7.2-rc.1 or later and is tested with
the version pinned in `src/test/node/mise.toml`. Managed sessions also support
Windows with detached supervision, and existing arf sessions are discovered and
adopted on every platform.

[SessGraphics](backends/sessGraphics.ts) owns jgd negotiation, its font-metrics worker, plot attribution/coalescing, SVG production, and resize transport. It emits display payloads with stable identities. The agent stores assets and journals references. Static graphics remains available without jgd; another backend can supply SVG/PNG directly.

Backend-specific preflight and private package installation live behind the registry and [sessPreparation.ts](backends/sessPreparation.ts). vscode-R installs the `sess` snapshot bundled with the extension; missing Imports use the configured repository. Common agent settings do not require a sess library or R path. The agent bundle cache is separate from the sess runtime cache. Existing flat launch configurations are normalized by `backendDescriptor()`; `withBackend()` derives compatibility fields for older readers. The [sess README](../../sess/README.md) documents its R hooks and wire protocol.

## Workspace, history, and output delivery

Workspace invalidations coalesce per session, with one inspection in flight and
one pending refresh. Obsolete connections cannot publish late metadata. Automatic
sess snapshots use structural metadata; custom member inspection remains an
explicit completion operation. Revisions omit unchanged workspace payloads while
metadata is recomputed to account for mutable R objects.

Interactive snapshots and large workspace events negotiate pull-based message
paging. Each wire frame stays within the protocol limit, including the complete
envelope and workspace. Pages belong to the requesting connection and expire;
reconnection requests a fresh snapshot rather than resubmitting R code.

Journal indexes map executions to retained byte ranges and committed display
references. They can be rebuilt from the journal after interrupted writes or
legacy restoration. Execution source and event working sets have byte limits;
the durable admission ledger still prevents duplicate execution after eviction.
Archived history reads use asynchronous file operations. Asset collection retains
its conservative behavior when a journal cannot establish which assets are live.

Console delivery keeps prefix snapshots of buffered text and appends only the
new suffix to existing notebook output. Rich displays keep their stable identities
and continue to replace changed frames. Failed or obsolete renders do not advance
the delivered offset. Notebook content and metadata edits invalidate execution-ID
lookups; output-only changes preserve the cell index. Completion timing still
includes the final output write.

## Backend contract and ordering

Use the types in [backend.ts](backend.ts) as the source of truth. The essential rules are:

- Subscribe to events before calling `start()`. A `ready` event establishes execution readiness and reports actual R metadata and negotiated capabilities. Startup alone does not authorize dispatch.
- `dispatch()` acknowledges transport, not evaluation completion. `started` and `finished` events establish the result and can arrive before the dispatch promise settles. The agent records admission and the current execution first; late replies must not complete an execution twice.
- Events carry execution IDs where known. External terminal output stays identifiable as external; missing source or uncertain boundaries must not be invented.
- A transport failure can leave execution outcome unknown. Block further dispatch until the outcome is established; never automatically retry submitted R code. Transport loss does not prove process death, particularly for adopted arf.
- Inspection is a typed set of workspace, hover/completion, and data-viewer operations. Keep sockets, subprocesses, wire packets, and transport request IDs inside the backend. `InspectionRequest.timeout` is a deadline, and a backend that can interrupt the request reports `inspectionDeadline`. Runtime requests to the editor use opaque backend IDs; expired prompts must not become actionable on replay.
- The agent validates input identity, generation, and controlling-client authorization. The backend delivers input/replies and handles interruption of submissions. A slow inspection ends at its execution deadline rather than by an interrupt request.
- Runtime capabilities come from the backend; persistence, history, rename, and queue cancellation remain agent-owned. Use capabilities and ownership for operational checks, with compatibility defaults for older manifests.

## Lifecycle

| Action | Contract |
| --- | --- |
| Close a view or disconnect the editor | Release the editor connection; keep the independent agent and R alive |
| Explicit Stop | Authorize through the agent and wait for confirmed runtime exit; queued work is cancelled unless the runtime refuses. An adopted process is only asked to shut down, and a refusal leaves the session and its queue unchanged |
| Restart | Validate and prepare the replacement before stopping R, retain the transcript, and create a fresh generation; adopted arf is restarted externally |
| Dispose the backend | Perform bounded, idempotent cleanup, reject pending calls, and suppress late callbacks; clean up managed processes, but leave adopted R alive and restore its hooks where possible |

Graphics flushes already-buffered updates before reporting execution completion and preserves attribution for later updates. Restart invalidates live table/device handles from the previous R generation; retained static output remains usable. Reconnection replays history without evaluation. The execution ledger is not a transaction system or a checkpoint of R memory.

The agent uses the extension host runtime by default: Electron in Node mode on desktop, or VS Code Server's Node remotely. The optional `r.interactive.nodePath` selects standalone Node.js 22+. Runtime and supervisor checks happen before package installation or stopping R for restart. Reconnection uses the existing agent without replacing its executable. The common launcher handles detached, tmux, and systemd supervision independently of the backend.

## Validation and design history

[interactiveBackend.test.ts](../test/node/interactiveBackend.test.ts) uses a scripted backend without sess configuration to exercise agent policy, event ordering, ambiguity, input, and lifecycle rules. Real-runtime, library-isolation, supervisor, editor, and renderer checks cover the integration; see the [test instructions](../../CONTRIBUTING.md#testing-r-interactive) and [analysis fixtures](../test/examples/README.md).

The [original plans and dated review reports](https://github.com/REditorSupport/vscode-R/tree/c2167d2cdb403375fa10ad3e29cde73a49cfc014/docs) are preserved at a fixed revision of [PR #1805](https://github.com/REditorSupport/vscode-R/pull/1805). They describe development history, not the current contract. The backend boundary originated in [this review](https://github.com/REditorSupport/vscode-R/pull/1805#pullrequestreview-5392223174).

## Windows

Control, sess, and jgd endpoints are named pipes with the default security
descriptor, which other users cannot open for writing; control and sess still
require the session token. Storage under `%LOCALAPPDATA%` and runtime directories
under `%TEMP%` rely on the inherited user-profile ACL, which the extension does
not rewrite. The detached agent has no editor-owned stdio and cannot leave a Job
Object that forbids breakaway.
