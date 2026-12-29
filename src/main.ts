import "./style.css";
import {defaultKeymap, history, historyKeymap} from "@codemirror/commands";
import {python} from "@codemirror/lang-python";
import {defaultHighlightStyle, syntaxHighlighting} from "@codemirror/language";
import {EditorState} from "@codemirror/state";
import {EditorView, keymap} from "@codemirror/view";
import {captureEvent, initializeAnalytics} from "./analytics";
import {initBuilder} from "./builder";
import {cloudJobDetail, initCloud} from "./cloud";
import {initTrainingProgress} from "./trainingprogress";
import {icon, initTooltips} from "./icons";
import {isaacTask, isaacTasks, onIsaacTasks, setIsaacTasks} from "./isaactasks";
import {frameToThumbnail, initTaskBoard, type TileRef} from "./taskboard";
import {expected, learnDuration, waitMeter, type Wait} from "./waitmeter";

initializeAnalytics();

const RENDER_BACKEND_URL = "https://mujocoweb-backend.onrender.com";
// A trycloudflare.com quick tunnel is temporary and must never be the default.
const DEFAULT_BACKEND_URL = RENDER_BACKEND_URL;
const EXPIRED_TUNNEL_URL = "https://thumbnail-delivers-solving-followed.trycloudflare.com";

function normalizeBackendUrl(value: string): string {
    const url = new URL(value);
    if (!(["http:", "https:"].includes(url.protocol))) {
        throw new Error("Backend URL must use HTTP or HTTPS.");
    }
    return url.toString().replace(/\/$/, "");
}

function resolveBackendUrl(): string {
    const query = new URLSearchParams(window.location.search).get("backend");
    if (query === "default") {
        localStorage.removeItem("mujocoweb-backend-url");
    } else if (query === "render") {
        localStorage.setItem("mujocoweb-backend-url", RENDER_BACKEND_URL);
    } else if (query) {
        try {
            localStorage.setItem("mujocoweb-backend-url", normalizeBackendUrl(query));
        } catch (error) {
            console.warn("Ignoring invalid backend URL:", error);
        }
    }
    const configured = import.meta.env.VITE_BACKEND_URL?.trim();
    let stored = localStorage.getItem("mujocoweb-backend-url");
    if (stored === EXPIRED_TUNNEL_URL) {
        localStorage.removeItem("mujocoweb-backend-url");
        stored = null;
    }
    try {
        return normalizeBackendUrl(stored || configured || DEFAULT_BACKEND_URL);
    } catch {
        return RENDER_BACKEND_URL;
    }
}

let backendUrl = resolveBackendUrl();

async function refreshPublishedBackendUrl(): Promise<void> {
    // Explicit per-browser overrides always take precedence over the public default.
    if (localStorage.getItem("mujocoweb-backend-url")) return;
    try {
        const response = await fetch(`/backend.json?t=${Date.now()}`, {cache: "no-store"});
        if (!response.ok) return;
        const config = await response.json() as {url?: unknown};
        if (typeof config.url !== "string") return;
        const url = normalizeBackendUrl(config.url);
        if (new URL(url).protocol !== "https:") return;
        backendUrl = url;
    } catch (error) {
        console.warn("Could not load published backend URL; using fallback:", error);
    }
}

function backendHttpUrl(path: string): string {
    return `${backendUrl}${path}`;
}

function backendWebSocketUrl(path: string): URL {
    const url = new URL(path, `${backendUrl}/`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url;
}

document.querySelector<HTMLDivElement>("#app")!.innerHTML = `
  <main class="page">
    <section id="demo-section" class="tab-content active">
      <section class="hero">
        <p class="eyebrow">Isaac Lab · MuJoCo · RunPod GPUs</p>
        <h1>Virtual Robotics Lab</h1>
        <p class="description">
          Build scenes, train robot policies on this PC or on rented GPUs, and watch them run live in the browser.
        </p>
      </section>

      <div id="taskBoard"></div>

      <div id="workbench" class="workbench">
        <aside id="editorLogsPanel" class="workbench-logs" aria-label="Backend logs">
          <div class="workbench-logs-header">
            <div><span class="panel-eyebrow">Live output</span><h2 id="editorLogsTitle">Simulation log</h2></div>
            <div class="workbench-logs-actions">
              <button id="editorLogsExpandButton" class="secondary-button" type="button" aria-expanded="false">Expand</button>
              <button id="editorLogsRefreshButton" class="secondary-button" type="button" aria-label="Refresh backend logs">↻</button>
            </div>
          </div>
          <p id="editorLogsMessage" class="generator-message" aria-live="polite"></p>
          <pre id="editorLogsOutput" class="editor-logs-output" aria-label="Backend logs">Loading public simulation logs…</pre>
          <p class="workbench-log-caption">Last 2,000 lines · refreshes every 5 seconds</p>
        </aside>

        <div id="simulationPane" class="simulation-pane">
      <section class="simulation-card">
        <div class="simulation-header">
          <div>
            <h2>Live Simulation</h2>
            <p id="statusText">Not connected</p>
          </div>

          <div class="controls">
            <span id="statusIndicator" class="status-indicator"></span>
            <select id="simulationEngineSelect" class="engine-select" aria-label="Simulation engine">
              <option value="isaaclab">NVIDIA Isaac Lab</option>
              <option value="mujoco">MuJoCo · DAPG</option>
            </select>
            <select id="isaacTaskSelect" class="engine-select" aria-label="Isaac Lab task"></select>
            <button id="sceneAccountButton" class="setup-button" type="button" aria-controls="sceneAccountPanel" aria-expanded="false">
              <span aria-hidden="true">◎</span><span id="sceneAccountLabel">User: Guest</span>
            </button>
            <div class="scene-toolbar" aria-label="Scene storage">
              <select id="sceneSelect" class="scene-toolbar-select" aria-label="Scene to load"><option value="">Loading scenes…</option></select>
              <button id="sceneLoadButton" class="setup-button scene-toolbar-button icon-only" type="button" data-tip="Load the selected scene" aria-label="Load the selected scene">${icon("load")}</button>
              <button id="sceneDeleteButton" class="setup-button scene-toolbar-button scene-delete-button icon-only" type="button" disabled data-tip="Delete the selected scene" aria-label="Delete the selected scene">${icon("trash")}</button>
              <input id="sceneNameInput" class="scene-toolbar-name" value="DAPG Relocate Start" maxlength="48" aria-label="Scene name for saving" />
              <button id="sceneSaveButton" class="setup-button scene-toolbar-button icon-only" type="button" data-tip="Save the scene under this name" aria-label="Save the scene under this name">${icon("save")}</button>
            </div>
            <div id="checkpointToolbar" class="checkpoint-toolbar" aria-label="Isaac policy checkpoint">
              <select id="checkpointSelect" aria-label="Policy checkpoint" hidden><option value="">Scripted preview</option></select>
              <div id="checkpointPicker" class="checkpoint-picker">
                <button id="checkpointMenuButton" class="checkpoint-menu-button" type="button" aria-haspopup="listbox" aria-expanded="false"><span id="checkpointMenuLabel">Scripted preview</span><span aria-hidden="true">▾</span></button>
                <div id="checkpointMenu" class="checkpoint-menu" role="listbox" hidden></div>
              </div>
              <button id="checkpointLoadButton" class="setup-button scene-toolbar-button icon-only" type="button" data-tip="Load the selected policy checkpoint" aria-label="Load the selected policy checkpoint">${icon("policy")}</button>
            </div>
            <button id="setupButton" class="setup-button icon-only" type="button" aria-haspopup="dialog" aria-controls="setupPanel" data-tip="Experiment setup: robot, task and objects" aria-label="Experiment setup: robot, task and objects">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <circle cx="12" cy="12" r="3"/>
                <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-4v-.08A1.7 1.7 0 0 0 8.94 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.52-1H3v-4h.08A1.7 1.7 0 0 0 4.6 8.94a1.7 1.7 0 0 0-.34-1.88L4.2 7l2.83-2.83.06.06A1.7 1.7 0 0 0 8.97 4.6 1.7 1.7 0 0 0 10 3.08V3h4v.08a1.7 1.7 0 0 0 1.06 1.52 1.7 1.7 0 0 0 1.88-.34L17 4.2 19.83 7l-.06.06a1.7 1.7 0 0 0-.34 1.88A1.7 1.7 0 0 0 20.92 10H21v4h-.08A1.7 1.7 0 0 0 19.4 15Z"/>
              </svg>
            </button>
            <button id="taskBoardButton" class="setup-button icon-only" type="button" data-tip="Environments &amp; tasks overview" aria-label="Environments and tasks overview">${icon("grid")}</button>
            <button id="codeEditorButton" class="setup-button icon-only" type="button" aria-controls="codeEditorPane" aria-expanded="false" data-tip="Code editor" aria-label="Code editor">${icon("code")}</button>
            <button id="trainingButton" class="setup-button icon-only" type="button" aria-controls="trainingPanel" aria-expanded="false" data-tip="Training on the backend computer" aria-label="Training on the backend computer">${icon("training")}</button>
            <button id="cloudButton" class="setup-button icon-only" type="button" aria-controls="cloudPanel" aria-expanded="false" data-tip="Training: progress chart, checkpoints, this PC and RunPod GPUs" aria-label="Training panel">${icon("cloud")}</button>
            <button id="demoModeButton" class="setup-button icon-only demo-icon" type="button" aria-controls="demoPanel" aria-expanded="false" data-tip="Demonstration mode: record keyboard demos" aria-label="Demonstration mode: record keyboard demos">${icon("record")}</button>
            <button id="isaacDesktopButton" class="setup-button icon-only" type="button" data-tip="Open the current scene in Isaac Lab on the backend computer" aria-label="Open the current scene in Isaac Lab on the backend computer">${icon("monitor")}</button>
            <button id="sceneEditButton" class="setup-button icon-only" type="button" hidden data-tip="Edit scene" aria-label="Edit scene">${icon("edit")}</button>
            <button id="startButton" type="button">
              <span class="playback-icon play-icon" aria-hidden="true"></span>
              <span class="playback-label">Start simulation</span>
            </button>
            <button id="episodeResetButton" class="setup-button icon-only" type="button" disabled data-tip="Reset robot and task object (camera stays)" aria-label="Reset robot and task object (camera stays)">${icon("reset")}</button>
          </div>
        </div>

        <section id="graspVariationControls" class="policy-evaluation-controls" hidden>
          <div class="policy-evaluation-copy"><strong>GraspGenX start variation</strong><span>Reset samples a new XY position and yaw. Tube and supports move together; no retraining needed. Success is not guaranteed.</span></div>
          <label>XY range <strong id="graspVariationPositionValue">±0.0 cm</strong><input id="graspVariationPosition" type="range" min="0" max="5" step="0.5" value="0" /></label>
          <label>Yaw range <strong id="graspVariationYawValue">±0°</strong><input id="graspVariationYaw" type="range" min="0" max="30" step="5" value="0" /></label>
          <span>Changes apply on ↻ Reset. Start with ±1 cm.</span>
        </section>
        <section id="policyEvaluationControls" class="policy-evaluation-controls" aria-label="Policy evaluation from demonstration">
          <div class="policy-evaluation-copy"><strong>Policy test start</strong><span>Restore the selected demonstration's initial state, then test the loaded policy.</span></div>
          <label>Demonstration<select id="policyEvaluationDemoSelect" aria-label="Demonstration start state"><option value="">No demonstration available</option></select></label>
          <label for="policyEvaluationVariation">Test-tube variation <strong id="policyEvaluationVariationValue">±0.0 cm</strong></label>
          <input id="policyEvaluationVariation" type="range" min="0" max="10" step="0.5" value="0" />
          <button id="policyEvaluationLoadButton" class="secondary-button" type="button" aria-pressed="false" disabled>Activate demo</button>
        </section>

        <div id="sceneAccountPanel" class="scene-account-panel" hidden>
          <div class="scene-account-copy"><strong>Test accounts</strong><span>No password is required in this version, so scenes are not private yet.</span></div>
          <div class="scene-account-field"><label for="sceneUserSelect">Existing users</label><div class="scene-account-row"><select id="sceneUserSelect" class="setup-select"><option value="">Loading users…</option></select><button id="sceneExistingUserButton" class="secondary-button" type="button">Open user</button></div></div>
          <div class="scene-account-field"><label for="sceneUserInput">Create user or enter name</label><div class="scene-account-row"><input id="sceneUserInput" class="setup-input" value="Guest" maxlength="32" autocomplete="username" /><button id="sceneUserButton" class="secondary-button" type="button">Create / open user</button></div></div>
          <p id="sceneAccountMessage" class="generator-message" aria-live="polite"></p>
          <p id="sceneMessage" class="generator-message" aria-live="polite"></p>
        </div>

        <section id="demoPanel" class="demo-panel" hidden>
          <div class="demo-panel-copy"><strong>Demonstration mode</strong><span>Move the end effector with the keyboard and record observation/action pairs for imitation learning.</span></div>
          <label>Name<input id="demoNameInput" value="Test tube grasp" maxlength="64" /></label>
          <div class="demo-actions"><button id="demoRecordButton" class="apply-button" type="button">Start recording</button><button id="demoStopButton" class="secondary-button" type="button" disabled>Stop & save</button></div>
          <div class="demo-keymap"><kbd>W</kbd><kbd>S</kbd> / <kbd>→</kbd><kbd>←</kbd> X &nbsp; <kbd>A</kbd><kbd>D</kbd> / <kbd>↑</kbd><kbd>↓</kbd> Y &nbsp; <kbd>Q</kbd><kbd>E</kbd> / <kbd>PageDown</kbd><kbd>PageUp</kbd> Z &nbsp; <kbd>O</kbd> Open &nbsp; <kbd>I</kbd> Close</div>
          <div class="demo-library"><button id="demoLibraryToggle" class="demo-library-toggle" type="button" aria-expanded="false"><span id="demoLibraryLabel">Saved demonstrations</span><span id="demoLibraryChevron" aria-hidden="true">▾</span></button><button id="demoPlayButton" class="secondary-button" type="button" disabled>Play selected demo</button></div>
          <div id="demoLibraryPanel" class="demo-library-panel" hidden><p>No saved demonstrations yet.</p></div>
          <p id="demoMessage" class="generator-message" aria-live="polite">Isaac Lab only. Click Start recording, then keep the movement keys pressed.</p>
        </section>

        <div class="simulation-window">
          <img
            id="simulationImage"
            alt="Live MuJoCo simulation"
            draggable="false"
          />

          <div id="placeholder" class="placeholder">
            <svg class="placeholder-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polygon points="5 3 19 12 5 21 5 3"/>
            </svg>
            <p>Press "Start Simulation" to begin</p>
          </div>

          <aside id="visionSensorPanel" class="vision-sensor-panel" hidden aria-label="Robot perception camera">
            <header><span>Robot perception camera</span><small id="visionPoseValue">Estimating position…</small></header>
            <img id="visionSensorImage" alt="RGB image from the fixed robot perception camera" />
          </aside>

          <div id="sceneDropPreview" class="scene-drop-preview" hidden aria-hidden="true">
            <span id="sceneDropShape" class="scene-drop-shape">▣</span>
            <span id="sceneDropLabel">Release to place</span>
          </div>
          <div id="sceneHoverIndicator" class="scene-hover-indicator" hidden aria-hidden="true"></div>
          <div id="sceneGizmo" class="scene-gizmo" hidden>
            <div class="scene-gizmo-toolbar"><span id="sceneGizmoName"></span><button type="button" data-gizmo-mode="move" class="active">Move</button><button type="button" data-gizmo-mode="rotate">Rotate</button></div>
            <svg id="sceneGizmoAxes" aria-label="Drag an axis to transform the selected asset"></svg>
          </div>
          <div id="sceneContextMenu" class="scene-context-menu" hidden role="menu">
            <button id="sceneDeleteAssetButton" type="button" role="menuitem">Delete object</button>
          </div>

          <div class="camera-controls" aria-label="Camera controls">
            <span id="cameraHelp">Drag to orbit · Scroll or pinch to zoom</span>
            <button id="resetCameraButton" class="icon-only" type="button" disabled data-tip="Reset camera view" aria-label="Reset camera view">${icon("focus")}</button>
          </div>
        </div>

        <div class="live-asset-bar" aria-label="Scene assets">
          <span>Scene assets</span>
          <button type="button" draggable="true" data-live-asset="box">▣ Cube</button>
          <button type="button" draggable="true" data-live-asset="sphere">● Sphere</button>
          <button type="button" draggable="true" data-live-asset="cylinder">▯ Cylinder</button>
          <button type="button" draggable="true" data-live-asset="hammer">⚒ Hammer</button>
          <button type="button" draggable="true" data-live-asset="kuka_allegro">KUKA Robot</button>
          <small>Drag into scene</small>
          <span id="incubatorControls" hidden>
            <button id="incubatorOpenButton" type="button" disabled>Open incubator</button>
            <button id="incubatorCloseButton" type="button" disabled>Close incubator</button>
            <small id="incubatorDoorValue">Door: closed</small>
          </span>
          <span id="cellLabControls" hidden>
            <button id="cellLabOverviewButton" type="button">Lab overview</button>
            <button id="cellLabWorkbenchButton" type="button">Workbench</button>
            <button id="cellLabInspectButton" type="button" hidden disabled title="After completion, open the outer door to inspect the tube through the closed glass door">Inspect incubator</button>
          </span>
        </div>

        <div class="metadata">
          <span>Episode: <strong id="episodeValue">—</strong></span>
          <span>Step: <strong id="stepValue">—</strong></span>
          <span>Reward: <strong id="rewardValue">—</strong></span>
          <span>Simulation Time: <strong id="timeValue">—</strong></span>
        </div>

        <div class="active-configuration" aria-label="Active experiment configuration">
          <span class="configuration-label">Configuration</span>
          <span id="configurationSummary">Adroit Hand · DAPG Relocation</span>
          <button id="editConfigurationButton" type="button">Edit</button>
        </div>

        <div class="info-banner">
          <svg class="info-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="10"/>
            <line x1="12" y1="16" x2="12" y2="12"/>
            <line x1="12" y1="8" x2="12.01" y2="8"/>
          </svg>
          <span id="interactionHint">Click on the simulation window to set target positions for the robotic hand</span>
        </div>
      </section>
        </div>
      </div>

      <div id="cloudDock" class="cloud-dock"></div>

      <div class="theory-section">
        <div class="theory-header">
          <h2>Technical Deep Dive</h2>
          <p class="theory-subtitle">Understanding the DAPG algorithm and its mathematical foundations</p>
        </div>

        <div class="theory-content">
          <div class="theory-block">
            <h3>Demo Augmented Policy Gradient (DAPG)</h3>
            <p>
              DAPG is a hybrid reinforcement learning algorithm that combines behavioral cloning with policy gradient methods
              to learn complex manipulation tasks. The key insight is to use expert demonstrations not just for initialization,
              but throughout training to guide policy optimization.
            </p>
            <div class="paper-reference">
              <svg class="paper-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                <polyline points="14 2 14 8 20 8"/>
              </svg>
              <a href="https://arxiv.org/abs/1709.10087" target="_blank" rel="noopener noreferrer">
                Learning Complex Dexterous Manipulation with Deep Reinforcement Learning and Demonstrations (Rajeswaran et al., 2017)
              </a>
            </div>
          </div>

          <div class="theory-block">
            <h3>Objective Function</h3>
            <p>The DAPG algorithm optimizes a combined objective that balances policy gradient and behavioral cloning:</p>
            <div class="equation">
              <code>L(θ) = L<sub>RL</sub>(θ) + λ<sub>0</sub>λ<sub>t</sub> L<sub>BC</sub>(θ)</code>
            </div>
            <p class="equation-desc">
              where <code>L<sub>RL</sub></code> is the standard policy gradient objective, <code>L<sub>BC</sub></code> is the behavioral cloning loss,
              and <code>λ<sub>t</sub></code> is a time-dependent weighting factor that decreases during training.
            </p>
          </div>

          <div class="theory-block">
            <h3>Policy Gradient Component</h3>
            <p>The reinforcement learning objective uses Natural Policy Gradient (NPG) / TRPO updates:</p>
            <div class="equation">
              <code>L<sub>RL</sub>(θ) = E<sub>τ∼π<sub>θ</sub></sub>[∑<sub>t</sub> A<sup>π</sup>(s<sub>t</sub>, a<sub>t</sub>)]</code>
            </div>
            <p class="equation-desc">
              where <code>A<sup>π</sup>(s, a)</code> is the advantage function estimating how much better action <code>a</code> is
              compared to the average action in state <code>s</code>.
            </p>
          </div>

          <div class="theory-block">
            <h3>Behavioral Cloning Component</h3>
            <p>The BC loss ensures the policy stays close to expert demonstrations:</p>
            <div class="equation">
              <code>L<sub>BC</sub>(θ) = E<sub>(s,a)∼D<sub>demo</sub></sub>[−log π<sub>θ</sub>(a|s)]</code>
            </div>
            <p class="equation-desc">
              where <code>D<sub>demo</sub></code> is the dataset of expert demonstrations, essentially maximum likelihood estimation
              on the demonstration data.
            </p>
          </div>

          <div class="theory-block">
            <h3>Advantage Function Estimation</h3>
            <p>DAPG uses Generalized Advantage Estimation (GAE) for variance reduction:</p>
            <div class="equation">
              <code>Â<sub>t</sub> = ∑<sub>l=0</sub><sup>∞</sup> (γλ)<sup>l</sup>δ<sub>t+l</sub></code>
            </div>
            <div class="equation">
              <code>δ<sub>t</sub> = r<sub>t</sub> + γV(s<sub>t+1</sub>) − V(s<sub>t</sub>)</code>
            </div>
            <p class="equation-desc">
              where <code>γ</code> is the discount factor, <code>λ</code> is the GAE parameter, and <code>V(s)</code> is the learned value function.
            </p>
          </div>

          <div class="theory-block">
            <h3>Adaptive Demonstration Weighting</h3>
            <p>The demonstration weight decays over time to allow the policy to improve beyond demonstrations:</p>
            <div class="equation">
              <code>λ<sub>t</sub> = max(λ<sub>final</sub>, λ<sub>init</sub> · (1 − t/T<sub>decay</sub>))</code>
            </div>
            <p class="equation-desc">
              Starting with high BC weight for stable initialization, gradually decreasing to allow pure RL exploration.
              Typical values: <code>λ<sub>init</sub> = 1.0</code>, <code>λ<sub>final</sub> = 0.01</code>.
            </p>
          </div>

          <div class="theory-block">
            <h3>Network Architecture</h3>
            <p>The policy network π<sub>θ</sub> is typically a multi-layer perceptron:</p>
            <div class="equation">
              <code>π<sub>θ</sub>(a|s) = N(μ<sub>θ</sub>(s), Σ)</code>
            </div>
            <p class="equation-desc">
              A Gaussian policy where <code>μ<sub>θ</sub></code> is the mean output by the neural network and <code>Σ</code>
              is a learned or fixed covariance matrix. The network typically has 2-3 hidden layers with 64-256 units each.
            </p>
          </div>

          <div class="theory-block">
            <h3>Key Advantages of DAPG</h3>
            <ul class="advantage-list">
              <li><strong>Sample Efficiency:</strong> Demonstrations provide a strong initialization, reducing training time by 5-10×</li>
              <li><strong>Stability:</strong> BC regularization prevents catastrophic forgetting and policy collapse</li>
              <li><strong>Beyond Demonstrations:</strong> Unlike pure imitation learning, DAPG can exceed expert performance</li>
              <li><strong>High-Dimensional Control:</strong> Successfully scales to 24+ DOF manipulation tasks</li>
            </ul>
          </div>

          <div class="theory-block">
            <h3>Implementation in This Demo</h3>
            <p>
              This demo uses a pre-trained DAPG policy for the Adroit hand environment. The policy was trained with:
            </p>
            <ul class="advantage-list">
              <li>~25 human demonstrations of the manipulation task</li>
              <li>Natural Policy Gradient updates with KL constraint of 0.01</li>
              <li>GAE with λ = 0.95, discount γ = 0.995</li>
              <li>Demonstration weight decay from 1.0 to 0.05 over 500 epochs</li>
              <li>Training time: ~50M environment steps (~12 hours on GPU)</li>
            </ul>
          </div>
        </div>
      </div>
    </section>

    <section id="about-section" class="tab-content">
      <div class="about-hero">
        <h1>About This Project</h1>
        <p class="about-subtitle">Bringing advanced reinforcement learning to the web</p>
      </div>

      <div class="about-grid">
        <div class="about-card">
          <div class="card-icon">🤖</div>
          <h3>DAPG Algorithm</h3>
          <p>
            Demo Augmented Policy Gradient (DAPG) combines behavioral cloning with policy gradient methods.
            The algorithm leverages expert demonstrations to bootstrap learning, then refines the policy through
            reinforcement learning. This hybrid approach enables complex dexterous manipulation tasks that
            would be infeasible with pure RL or imitation learning alone.
          </p>
        </div>

        <div class="about-card">
          <div class="card-icon">🦾</div>
          <h3>Dexterous Manipulation</h3>
          <p>
            This demo showcases a 24-DOF robotic hand (Adroit) trained on the RoboHive benchmark suite.
            The policy controls complex finger movements to manipulate objects with human-like dexterity.
            Tasks include in-hand rotation, pen spinning, and precise object placement - all learned through
            trial and error in simulation.
          </p>
        </div>

        <div class="about-card">
          <div class="card-icon">⚡</div>
          <h3>MuJoCo Physics</h3>
          <p>
            MuJoCo (Multi-Joint dynamics with Contact) is a high-performance physics engine developed for
            robotics and biomechanics. It provides accurate contact dynamics, compliant mechanisms, and
            efficient computation - running at 500+ FPS on the backend to deliver smooth, real-time
            simulation feedback.
          </p>
        </div>

        <div class="about-card">
          <div class="card-icon">☁️</div>
          <h3>Cloud Architecture</h3>
          <p>
            The simulation runs entirely in the cloud on Python-based infrastructure. WebSocket connections
            stream rendered frames to the browser at 30 FPS. This serverless architecture enables anyone to
            experience cutting-edge robotics research without local GPU requirements or complex dependencies.
          </p>
        </div>

        <div class="about-card">
          <div class="card-icon">🎯</div>
          <h3>Interactive Control</h3>
          <p>
            Click anywhere in the simulation to set target positions. The neural network policy processes
            proprioceptive feedback (joint angles, velocities) and target coordinates to generate torque
            commands. Watch as the hand autonomously plans and executes reaching motions to achieve your
            specified goals.
          </p>
        </div>

        <div class="about-card">
          <div class="card-icon">🔬</div>
          <h3>Research Impact</h3>
          <p>
            DAPG has been widely adopted in robotic manipulation research. By making this technology accessible
            through the browser, we democratize access to state-of-the-art RL techniques. This platform serves
            as both an educational tool and a testbed for exploring human-robot interaction paradigms.
          </p>
        </div>
      </div>

      <div class="tech-stack">
        <h3>Technology Stack</h3>
        <div class="tech-tags">
          <span class="tech-tag">Python</span>
          <span class="tech-tag">MuJoCo</span>
          <span class="tech-tag">PyTorch</span>
          <span class="tech-tag">RoboHive</span>
          <span class="tech-tag">WebSocket</span>
          <span class="tech-tag">TypeScript</span>
          <span class="tech-tag">Cloud Deploy</span>
          <span class="tech-tag">Real-time Rendering</span>
        </div>
      </div>
    </section>
  </main>

  <div id="setupOverlay" class="setup-overlay" hidden></div>
  <aside id="setupPanel" class="setup-panel" role="dialog" aria-modal="true" aria-labelledby="setupTitle" hidden>
    <form id="setupForm" class="setup-form">
      <header class="setup-panel-header">
        <div>
          <p class="panel-eyebrow">Simulation configuration</p>
          <h2 id="setupTitle">Experiment setup</h2>
          <p>Choose what the simulator should load for the next session.</p>
        </div>
        <button id="closeSetupButton" class="icon-button" type="button" aria-label="Close experiment setup">×</button>
      </header>

      <div class="setup-panel-content">
        <div class="preview-notice" role="note">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>
          </svg>
          <div>
            <strong>Preset tasks are connected</strong>
            <span>Task selections are sent to the backend. Advanced filenames are saved locally for a future custom-file workflow.</span>
          </div>
        </div>

        <section class="setup-section ai-builder">
          <div class="setup-section-heading">
            <span class="section-number">AI</span>
            <div><h3>Create an object with AI</h3><p>Describe a graspable object in your own words.</p></div>
          </div>
          <label class="field-label" for="objectPrompt">What should the hand manipulate?</label>
          <textarea id="objectPrompt" class="setup-input object-prompt" maxlength="600" rows="4" placeholder="For example: A small red dumbbell with blue rounded ends"></textarea>
          <div class="prompt-examples" aria-label="Example descriptions">
            <button type="button" data-prompt="A small red cube with softly rounded proportions">Red cube</button>
            <button type="button" data-prompt="A miniature dumbbell with a silver handle and two blue ends">Dumbbell</button>
            <button type="button" data-prompt="A yellow toy rocket with a pointed nose and small side boosters">Toy rocket</button>
          </div>
          <button id="generateObjectButton" class="generate-button" type="button">Generate object</button>
          <p id="generatorMessage" class="generator-message" aria-live="polite"></p>
          <div id="generatedObjectCard" class="generated-object" hidden>
            <div><span>Generated design</span><strong id="generatedObjectName"></strong></div>
            <p id="generatedObjectSummary"></p>
            <span id="generatedObjectParts" class="parts-badge"></span>
          </div>
          <p class="experimental-note">Experimental: the existing policy was trained on its original object, so unusual shapes may be difficult for the hand.</p>
        </section>

        <details class="advanced-settings object-code-editor">
          <summary>Edit simulation object as JSON</summary>
          <p>Change the object used by the Relocate task. This is simulation data, not executable Python. Drafts stay in this browser; the backend validates the object again before running it.</p>
          <textarea id="objectCodeInput" class="setup-input object-code-input" rows="16" spellcheck="false" aria-label="Object JSON code"></textarea>
          <div class="object-code-actions">
            <button id="loadObjectCodeButton" class="secondary-button" type="button">Load current object</button>
            <button id="applyObjectCodeButton" class="generate-button" type="button">Validate and use object</button>
          </div>
          <p id="objectCodeMessage" class="generator-message" aria-live="polite"></p>
        </details>

        <details class="advanced-settings scene-editor" open>
          <summary>Backend scene editor</summary>
          <p>Choose assets to add to the scene draft. Loading and saving scenes is available from the User menu in the Live Simulation toolbar.</p>
          <div id="sceneAssetPalette" class="scene-asset-palette">
            <button type="button" data-scene-asset="box">▣ Cube</button>
            <button type="button" data-scene-asset="sphere">● Sphere</button>
            <button type="button" data-scene-asset="cylinder">▯ Cylinder</button>
            <button type="button" data-scene-asset="hammer">⚒ Hammer</button>
            <button type="button" data-scene-asset="kuka_allegro">KUKA Robot</button>
          </div>
          <div id="sceneDraft" class="scene-draft">Start with the DAPG Relocate cube, or add an asset above.</div>
        </details>

        <section class="setup-section">
          <div class="setup-section-heading">
            <span class="section-number">01</span>
            <div><h3>Robot</h3><p>The physical model and task environment.</p></div>
          </div>
          <label class="field-label" for="robotPreset">Manipulation task</label>
          <select id="robotPreset" class="setup-select">
            <option value="adroit-relocate">Adroit Hand — Object relocation</option>
            <option value="adroit-hammer">Adroit Hand — Hammer a nail</option>
            <option value="adroit-door">Adroit Hand — Open a door</option>
            <option value="adroit-pen">Adroit Hand — Reorient a pen</option>
          </select>
          <div class="file-field">
            <div class="file-icon">XML</div>
            <div class="file-copy"><span>Model file</span><strong id="robotFileDisplay">relocate_clean.xml</strong></div>
            <span class="file-status">Ready</span>
          </div>
        </section>

        <section class="setup-section">
          <div class="setup-section-heading">
            <span class="section-number">02</span>
            <div><h3>Policy</h3><p>The controller used to generate hand actions.</p></div>
          </div>
          <label class="field-label" for="policyPreset">Policy</label>
          <select id="policyPreset" class="setup-select">
            <option value="dapg-relocate">DAPG — Relocation policy</option>
            <option value="dapg-hammer">DAPG — Hammer policy</option>
            <option value="dapg-door">DAPG — Door policy</option>
            <option value="dapg-pen">DAPG — Pen policy</option>
          </select>
          <div class="file-field">
            <div class="file-icon">PKL</div>
            <div class="file-copy"><span>Checkpoint</span><strong id="policyFileDisplay">policy_paul.pkl</strong></div>
            <span class="file-status">Compatible</span>
          </div>
        </section>

        <details class="advanced-settings">
          <summary>Advanced file settings</summary>
          <p>Stage different filenames without exposing server paths. The backend will validate these before loading them.</p>
          <label class="field-label" for="robotFileInput">MuJoCo model filename</label>
          <input id="robotFileInput" class="setup-input" name="robotFile" value="relocate_clean.xml" autocomplete="off" spellcheck="false" />
          <label class="field-label" for="policyFileInput">Policy filename</label>
          <input id="policyFileInput" class="setup-input" name="policyFile" value="policy_paul.pkl" autocomplete="off" spellcheck="false" />
          <p id="fileValidationMessage" class="validation-message" aria-live="polite"></p>
        </details>
      </div>

      <footer class="setup-panel-footer">
        <button id="resetSetupButton" class="secondary-button" type="button">Reset</button>
        <button class="apply-button" type="submit">Apply configuration</button>
      </footer>
    </form>
  </aside>

  <aside id="codeEditorPane" class="code-editor-pane" aria-label="Source editor">
    <button id="codeEditorRailButton" class="code-editor-rail" type="button" aria-label="Open code editor">Code editor</button>
    <section id="codeEditorDialog" class="code-editor-dialog" aria-labelledby="codeEditorTitle">
      <header class="code-editor-header">
        <div>
          <p class="panel-eyebrow">Advanced · public source browser</p>
          <h2 id="codeEditorTitle">Simulation source editor</h2>
          <p id="codeEditorSubtitle">Changes to Python run on the backend computer. A syntax check is not a security check.</p>
        </div>
        <button id="closeCodeEditorButton" class="secondary-button" type="button" aria-label="Return to simulation">← Simulation</button>
      </header>
      <div class="code-editor-body">
        <div class="editor-owner-bar">
          <span><strong>Public read-only mode</strong> · browsing source files needs no password.</span>
          <div>
            <input id="editorPassword" class="setup-input" type="password" autocomplete="off" placeholder="Owner password for editing" aria-label="Owner password" />
            <button id="editorConnectButton" class="secondary-button" type="button">Enable owner editing</button>
          </div>
        </div>
        <div class="editor-workspace">
          <aside class="repository-explorer" aria-label="Repository explorer">
            <div class="repository-explorer-header"><span>Explorer</span><button id="editorTreeReloadButton" class="secondary-button" type="button" disabled aria-label="Reload repository tree">↻</button></div>
            <div id="editorTree" class="editor-tree" tabindex="0" aria-live="polite">Loading public source tree…</div>
          </aside>
          <div class="editor-document">
            <div class="code-editor-toolbar">
              <strong id="editorCurrentFile">Choose a source file</strong>
              <button id="editorBackButton" class="secondary-button" type="button" disabled>← Back</button>
              <button id="editorForwardButton" class="secondary-button" type="button" disabled>Forward →</button>
              <button id="editorLoadButton" class="secondary-button" type="button" disabled>Reload file</button>
            </div>
            <p id="editorDescription" class="experimental-note"></p>
            <div id="editorContent" class="code-editor-content" aria-label="Source code"></div>
            <div class="code-editor-toolbar">
              <button id="editorSaveButton" class="apply-button" type="button" disabled>Save and restart backend</button>
              <select id="editorRevisionSelect" class="setup-select" aria-label="Backup version" disabled><option>Choose a backup</option></select>
              <button id="editorRestoreButton" class="secondary-button" type="button" disabled>Restore backup</button>
            </div>
          </div>
        </div>
        <p id="editorMessage" class="generator-message" aria-live="polite"></p>
      </div>
    </section>
  </aside>

  <button id="aiAssistantLauncher" class="ai-assistant-launcher" type="button" aria-controls="aiAssistantPanel" aria-expanded="false" aria-label="Open AI assistant">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l1.45 5.05L18.5 8.5l-5.05 1.45L12 15l-1.45-5.05L5.5 8.5l5.05-1.45L12 2Z"/><path d="M19 14l.8 2.7 2.7.8-2.7.8L19 21l-.8-2.7-2.7-.8 2.7-.8L19 14Z"/></svg>
    <span>AI</span>
  </button>
  <aside id="aiAssistantPanel" class="ai-assistant-panel" aria-label="AI assistant" hidden>
    <header class="ai-assistant-header">
      <div><span class="panel-eyebrow">AI assistant</span><strong>Simulation copilot</strong></div>
      <div class="ai-assistant-actions">
        <button id="aiAssistantClearButton" type="button" title="Clear conversation">Clear</button>
        <button id="aiAssistantMaximizeButton" type="button" title="Maximize assistant" aria-label="Maximize assistant">↗</button>
        <button id="aiAssistantMinimizeButton" type="button" title="Minimize assistant" aria-label="Minimize assistant">—</button>
      </div>
    </header>
    <div class="ai-mode-tabs" role="tablist" aria-label="Assistant mode">
      <button id="aiModeChat" type="button" role="tab" aria-selected="true">Chat</button>
      <button id="aiModeBuilder" type="button" role="tab" aria-selected="false">Environment Builder</button>
    </div>
    <div id="aiBuilderView" class="ai-builder-view" hidden></div>
    <div class="ai-assistant-context">
      <span aria-hidden="true">◉</span><span id="aiAssistantContext">Isaac Lab · no source file selected</span>
      <label class="ai-model-picker" title="Which AI model answers"><span class="sr-only">AI model</span><select id="aiAssistantModel"><option value="claude-opus-5-6">Claude Opus 5.6</option><option value="claude-opus-5-5" selected>Claude Opus 5.5</option><option value="claude-sonnet-5-5">Claude Sonnet 5.5</option><option value="claude-haiku-5-5">Claude Haiku 5.5</option><option value="gpt-5.4-mini">GPT-5.4 mini</option></select></label>
      <label class="ai-file-context-toggle" title="When enabled, the current file is sent to the selected AI provider with your next message"><input id="aiAssistantIncludeFile" type="checkbox" /> Share current file</label>
    </div>
    <div id="aiAssistantMessages" class="ai-assistant-messages" aria-live="polite"></div>
    <form id="aiAssistantForm" class="ai-assistant-form">
      <label class="sr-only" for="aiAssistantInput">Message to the AI assistant</label>
      <textarea id="aiAssistantInput" rows="2" maxlength="4000" placeholder="Ask about the simulation or the open source file…"></textarea>
      <div class="ai-assistant-submit-actions">
        <button id="aiAssistantSceneButton" class="ai-scene-button" type="button">Build scene</button>
        <button id="aiAssistantSendButton" type="submit">Send</button>
      </div>
    </form>
    <p class="ai-assistant-note">Safety-checked and rate-limited · <span id="aiAssistantQuota">file sharing is off</span>. The assistant never saves or executes code automatically.</p>
  </aside>
  <aside id="trainingPanel" class="training-panel" aria-label="Policy training" hidden>
    <header class="training-panel-header">
      <div><span id="trainingEngineLabel" class="panel-eyebrow">MuJoCo · DAPG</span><strong>Policy training</strong></div>
      <button id="trainingCloseButton" class="secondary-button" type="button">Close</button>
    </header>
    <p id="trainingSafety" class="training-safety">Fine-tunes a private copy of the stable Relocate checkpoint. The reference checkpoint is never overwritten.</p>
    <div class="training-controls">
      <label>Checkpoint name<input id="trainingName" type="text" maxlength="48" placeholder="Automatic name" /></label>
      <label>Iterations · additional when resuming<input id="trainingIterations" type="number" min="1" step="1" value="10" /></label>
      <label id="trainingTrajectoriesLabel">Trajectories<input id="trainingTrajectories" type="number" min="1" max="8" value="3" /></label>
      <label id="trainingHorizonLabel">Horizon<input id="trainingHorizon" type="number" min="20" max="500" value="200" /></label>
      <label id="trainingEnvironmentsLabel" hidden>Parallel environments<select id="trainingEnvironments"><option value="16">16</option><option value="32">32</option><option value="64">64</option><option value="128">128</option><option value="256" selected>256 · recommended</option><option value="512">512 · experimental</option></select></label>
      <label id="trainingResumeLabel" hidden>Continue training from checkpoint<select id="trainingResumeSelect"><option value="">From scratch</option></select><small>Demo checkpoints restore their demos and curriculum automatically, without repeating BC.</small></label>
      <label id="trainingDemosLabel" class="training-demos-label" hidden>Warm start from demonstrations<select id="trainingDemosSelect" multiple size="3" aria-label="Demonstrations used for behavior cloning"></select><small>Optional · Ctrl/Cmd-click selects several demos</small></label>
      <label id="trainingBcEpochsLabel" hidden>Imitation epochs<input id="trainingBcEpochs" type="number" min="1" max="2000" step="1" value="200" /></label>
      <label>Seed<input id="trainingSeed" type="number" min="0" value="123" /></label>
    </div>
    <div class="training-actions">
      <button id="trainingStartButton" class="apply-button" type="button">Start new training run</button>
      <button id="trainingStopButton" class="secondary-button" type="button" disabled>Stop</button>
      <button id="trainingCancelButton" class="training-cancel-button" type="button" disabled>Cancel training</button>
      <label class="training-run-history"><span>Progress history · one entry per training run</span><select id="trainingRunSelect" aria-label="Training run progress history"><option value="">No runs yet</option></select></label>
    </div>
    <p id="trainingActiveRun" class="generator-message" aria-live="polite"></p>
    <p id="trainingMessage" class="generator-message" aria-live="polite">Ready to create an isolated training run.</p>
    <p id="trainingImitationResult" class="generator-message" hidden></p>
    <p id="trainingDemoGuidance" class="generator-message" hidden></p>
    <div class="training-metrics">
      <article><span>Status</span><strong id="trainingStatus">Idle</strong></article>
      <article><span>Iteration</span><strong id="trainingIteration">0 / 0</strong></article>
      <article><span>Mean reward</span><strong id="trainingReward">—</strong></article>
      <article><span id="trainingLossLabel">VF error</span><strong id="trainingLoss">—</strong></article>
    </div>
    <section class="training-chart-card">
      <div><strong>Learning progress</strong><span>Reward, value-function error, and imitation loss</span></div>
      <svg id="trainingChart" viewBox="0 0 640 220" role="img" aria-label="Training reward and loss chart"></svg>
      <div class="training-chart-legend"><span class="reward">Mean reward</span><span class="loss">VF error after</span><span class="bc-loss">BC loss (log scale)</span></div>
    </section>
    <div class="training-checkpoints"><strong>New checkpoints</strong><span id="trainingCheckpoints">None yet</span></div>
  </aside>
`;

const startButton =
    document.querySelector<HTMLButtonElement>("#startButton")!;
const episodeResetButton = document.querySelector<HTMLButtonElement>("#episodeResetButton")!;
const sceneEditButton = document.querySelector<HTMLButtonElement>("#sceneEditButton")!;
const trainingButton = document.querySelector<HTMLButtonElement>("#trainingButton")!;
const demoModeButton = document.querySelector<HTMLButtonElement>("#demoModeButton")!;
const demoPanel = document.querySelector<HTMLElement>("#demoPanel")!;
const demoNameInput = document.querySelector<HTMLInputElement>("#demoNameInput")!;
const demoRecordButton = document.querySelector<HTMLButtonElement>("#demoRecordButton")!;
const demoStopButton = document.querySelector<HTMLButtonElement>("#demoStopButton")!;
const demoLibraryToggle = document.querySelector<HTMLButtonElement>("#demoLibraryToggle")!;
const demoLibraryLabel = document.querySelector<HTMLElement>("#demoLibraryLabel")!;
const policyEvaluationControls = document.querySelector<HTMLElement>("#policyEvaluationControls")!;
const policyEvaluationDemoSelect = document.querySelector<HTMLSelectElement>("#policyEvaluationDemoSelect")!;
const policyEvaluationVariation = document.querySelector<HTMLInputElement>("#policyEvaluationVariation")!;
const policyEvaluationVariationValue = document.querySelector<HTMLElement>("#policyEvaluationVariationValue")!;
const policyEvaluationLoadButton = document.querySelector<HTMLButtonElement>("#policyEvaluationLoadButton")!;
const demoLibraryChevron = document.querySelector<HTMLElement>("#demoLibraryChevron")!;
const demoLibraryPanel = document.querySelector<HTMLElement>("#demoLibraryPanel")!;
const demoPlayButton = document.querySelector<HTMLButtonElement>("#demoPlayButton")!;
const demoMessage = document.querySelector<HTMLParagraphElement>("#demoMessage")!;
const isaacDesktopButton = document.querySelector<HTMLButtonElement>("#isaacDesktopButton")!;
const trainingPanel = document.querySelector<HTMLElement>("#trainingPanel")!;
const trainingCloseButton = document.querySelector<HTMLButtonElement>("#trainingCloseButton")!;
const trainingStartButton = document.querySelector<HTMLButtonElement>("#trainingStartButton")!;
const trainingStopButton = document.querySelector<HTMLButtonElement>("#trainingStopButton")!;
const trainingCancelButton = document.querySelector<HTMLButtonElement>("#trainingCancelButton")!;
const trainingRunSelect = document.querySelector<HTMLSelectElement>("#trainingRunSelect")!;
const trainingName = document.querySelector<HTMLInputElement>("#trainingName")!;
const trainingEngineLabel = document.querySelector<HTMLElement>("#trainingEngineLabel")!;
const trainingSafety = document.querySelector<HTMLElement>("#trainingSafety")!;
const trainingIterations = document.querySelector<HTMLInputElement>("#trainingIterations")!;
const trainingTrajectories = document.querySelector<HTMLInputElement>("#trainingTrajectories")!;
const trainingHorizon = document.querySelector<HTMLInputElement>("#trainingHorizon")!;
const trainingTrajectoriesLabel = document.querySelector<HTMLElement>("#trainingTrajectoriesLabel")!;
const trainingHorizonLabel = document.querySelector<HTMLElement>("#trainingHorizonLabel")!;
const trainingEnvironmentsLabel = document.querySelector<HTMLElement>("#trainingEnvironmentsLabel")!;
const trainingEnvironments = document.querySelector<HTMLSelectElement>("#trainingEnvironments")!;
const trainingResumeLabel = document.querySelector<HTMLElement>("#trainingResumeLabel")!;
const trainingResumeSelect = document.querySelector<HTMLSelectElement>("#trainingResumeSelect")!;
const trainingDemosLabel = document.querySelector<HTMLElement>("#trainingDemosLabel")!;
const trainingDemosSelect = document.querySelector<HTMLSelectElement>("#trainingDemosSelect")!;
const trainingBcEpochsLabel = document.querySelector<HTMLElement>("#trainingBcEpochsLabel")!;
const trainingBcEpochs = document.querySelector<HTMLInputElement>("#trainingBcEpochs")!;
const trainingSeed = document.querySelector<HTMLInputElement>("#trainingSeed")!;
const trainingMessage = document.querySelector<HTMLParagraphElement>("#trainingMessage")!;
const trainingStatus = document.querySelector<HTMLElement>("#trainingStatus")!;
const trainingIteration = document.querySelector<HTMLElement>("#trainingIteration")!;
const trainingReward = document.querySelector<HTMLElement>("#trainingReward")!;
const trainingLoss = document.querySelector<HTMLElement>("#trainingLoss")!;
const trainingLossLabel = document.querySelector<HTMLElement>("#trainingLossLabel")!;
const trainingChart = document.querySelector<SVGSVGElement>("#trainingChart")!;
const trainingCheckpoints = document.querySelector<HTMLElement>("#trainingCheckpoints")!;
const resetCameraButton = document.querySelector<HTMLButtonElement>("#resetCameraButton")!;

const simulationImage =
    document.querySelector<HTMLImageElement>("#simulationImage")!;
const visionSensorPanel = document.querySelector<HTMLElement>("#visionSensorPanel")!;
const visionSensorImage = document.querySelector<HTMLImageElement>("#visionSensorImage")!;
const visionPoseValue = document.querySelector<HTMLElement>("#visionPoseValue")!;
let lastVisionFrameRefresh = 0;

const placeholder =
    document.querySelector<HTMLDivElement>("#placeholder")!;
const placeholderMessage = placeholder.querySelector<HTMLParagraphElement>("p")!;
const simulationWaitBox = document.createElement("div");
placeholder.append(simulationWaitBox);
let simulationWait: Wait | null = null;
/** Shows what the live simulation is waiting for; `done` remembers how long the previous wait really took. */
function setSimulationWait(wait: Wait | null, done = false): void {
    if (done && simulationWait?.learn) learnDuration(simulationWait.learn, (Date.now() - simulationWait.since) / 1000);
    simulationWait = wait;
    placeholderMessage.hidden = wait !== null;
    simulationWaitBox.replaceChildren(...(wait ? [waitMeter(wait)] : []));
}
// The first picture hides the placeholder: the wait is over.
new MutationObserver(() => {
    if (simulationWait && placeholder.classList.contains("hidden")) setSimulationWait(null, true);
}).observe(placeholder, {attributes: true, attributeFilter: ["class"]});
const sceneDropPreview = document.querySelector<HTMLDivElement>("#sceneDropPreview")!;
const sceneHoverIndicator = document.querySelector<HTMLDivElement>("#sceneHoverIndicator")!;
const sceneContextMenu = document.querySelector<HTMLDivElement>("#sceneContextMenu")!;
const sceneDeleteAssetButton = document.querySelector<HTMLButtonElement>("#sceneDeleteAssetButton")!;
const sceneDropShape = document.querySelector<HTMLElement>("#sceneDropShape")!;
const sceneDropLabel = document.querySelector<HTMLElement>("#sceneDropLabel")!;

const statusText =
    document.querySelector<HTMLParagraphElement>("#statusText")!;

const statusIndicator =
    document.querySelector<HTMLSpanElement>("#statusIndicator")!;
const simulationEngineSelect = document.querySelector<HTMLSelectElement>("#simulationEngineSelect")!;
const isaacTaskSelect = document.querySelector<HTMLSelectElement>("#isaacTaskSelect")!;
const cameraHelp = document.querySelector<HTMLElement>("#cameraHelp")!;

const episodeValue =
    document.querySelector<HTMLElement>("#episodeValue")!;

const stepValue =
    document.querySelector<HTMLElement>("#stepValue")!;

const rewardValue =
    document.querySelector<HTMLElement>("#rewardValue")!;

const timeValue =
    document.querySelector<HTMLElement>("#timeValue")!;

const setupButton = document.querySelector<HTMLButtonElement>("#setupButton")!;
const editConfigurationButton = document.querySelector<HTMLButtonElement>("#editConfigurationButton")!;
const closeSetupButton = document.querySelector<HTMLButtonElement>("#closeSetupButton")!;
const resetSetupButton = document.querySelector<HTMLButtonElement>("#resetSetupButton")!;
const setupPanel = document.querySelector<HTMLElement>("#setupPanel")!;
const setupOverlay = document.querySelector<HTMLDivElement>("#setupOverlay")!;
const setupForm = document.querySelector<HTMLFormElement>("#setupForm")!;
const robotFileInput = document.querySelector<HTMLInputElement>("#robotFileInput")!;
const policyFileInput = document.querySelector<HTMLInputElement>("#policyFileInput")!;
const robotFileDisplay = document.querySelector<HTMLElement>("#robotFileDisplay")!;
const policyFileDisplay = document.querySelector<HTMLElement>("#policyFileDisplay")!;
const configurationSummary = document.querySelector<HTMLElement>("#configurationSummary")!;
const fileValidationMessage = document.querySelector<HTMLParagraphElement>("#fileValidationMessage")!;
const robotPreset = document.querySelector<HTMLSelectElement>("#robotPreset")!;
const policyPreset = document.querySelector<HTMLSelectElement>("#policyPreset")!;
const interactionHint = document.querySelector<HTMLElement>("#interactionHint")!;
const objectPrompt = document.querySelector<HTMLTextAreaElement>("#objectPrompt")!;
const generateObjectButton = document.querySelector<HTMLButtonElement>("#generateObjectButton")!;
const generatorMessage = document.querySelector<HTMLParagraphElement>("#generatorMessage")!;
const generatedObjectCard = document.querySelector<HTMLDivElement>("#generatedObjectCard")!;
const generatedObjectName = document.querySelector<HTMLElement>("#generatedObjectName")!;
const generatedObjectSummary = document.querySelector<HTMLParagraphElement>("#generatedObjectSummary")!;
const generatedObjectParts = document.querySelector<HTMLElement>("#generatedObjectParts")!;
const sceneNameInput = document.querySelector<HTMLInputElement>("#sceneNameInput")!;
const sceneSaveButton = document.querySelector<HTMLButtonElement>("#sceneSaveButton")!;
const sceneUserInput = document.querySelector<HTMLInputElement>("#sceneUserInput")!;
const sceneUserButton = document.querySelector<HTMLButtonElement>("#sceneUserButton")!;
const sceneUserSelect = document.querySelector<HTMLSelectElement>("#sceneUserSelect")!;
const sceneExistingUserButton = document.querySelector<HTMLButtonElement>("#sceneExistingUserButton")!;
const sceneAccountButton = document.querySelector<HTMLButtonElement>("#sceneAccountButton")!;
const sceneAccountLabel = document.querySelector<HTMLElement>("#sceneAccountLabel")!;
const sceneAccountPanel = document.querySelector<HTMLElement>("#sceneAccountPanel")!;
const sceneAccountMessage = document.querySelector<HTMLParagraphElement>("#sceneAccountMessage")!;
const sceneSelect = document.querySelector<HTMLSelectElement>("#sceneSelect")!;
const sceneLoadButton = document.querySelector<HTMLButtonElement>("#sceneLoadButton")!;
const sceneDeleteButton = document.querySelector<HTMLButtonElement>("#sceneDeleteButton")!;
const checkpointToolbar = document.querySelector<HTMLElement>("#checkpointToolbar")!;
const checkpointSelect = document.querySelector<HTMLSelectElement>("#checkpointSelect")!;
const checkpointLoadButton = document.querySelector<HTMLButtonElement>("#checkpointLoadButton")!;
const checkpointPicker = document.querySelector<HTMLElement>("#checkpointPicker")!;
const checkpointMenuButton = document.querySelector<HTMLButtonElement>("#checkpointMenuButton")!;
const checkpointMenuLabel = document.querySelector<HTMLElement>("#checkpointMenuLabel")!;
const checkpointMenu = document.querySelector<HTMLElement>("#checkpointMenu")!;
const sceneGizmo = document.querySelector<HTMLElement>("#sceneGizmo")!;
const sceneGizmoAxes = document.querySelector<SVGSVGElement>("#sceneGizmoAxes")!;
const sceneGizmoName = document.querySelector<HTMLElement>("#sceneGizmoName")!;
const sceneDraft = document.querySelector<HTMLElement>("#sceneDraft")!;
const sceneMessage = document.querySelector<HTMLParagraphElement>("#sceneMessage")!;
const codeEditorButton = document.querySelector<HTMLButtonElement>("#codeEditorButton")!;
const codeEditorRailButton = document.querySelector<HTMLButtonElement>("#codeEditorRailButton")!;
const codeEditorPane = document.querySelector<HTMLElement>("#codeEditorPane")!;
const codeEditorDialog = document.querySelector<HTMLElement>("#codeEditorDialog")!;
const codeEditorTitle = document.querySelector<HTMLElement>("#codeEditorTitle")!;
const codeEditorSubtitle = document.querySelector<HTMLElement>("#codeEditorSubtitle")!;
const workbench = document.querySelector<HTMLElement>("#workbench")!;
const simulationPane = document.querySelector<HTMLElement>("#simulationPane")!;
const closeCodeEditorButton = document.querySelector<HTMLButtonElement>("#closeCodeEditorButton")!;
const editorPassword = document.querySelector<HTMLInputElement>("#editorPassword")!;
const editorTree = document.querySelector<HTMLElement>("#editorTree")!;
const editorTreeReloadButton = document.querySelector<HTMLButtonElement>("#editorTreeReloadButton")!;
const editorCurrentFile = document.querySelector<HTMLElement>("#editorCurrentFile")!;
const editorConnectButton = document.querySelector<HTMLButtonElement>("#editorConnectButton")!;
const editorBackButton = document.querySelector<HTMLButtonElement>("#editorBackButton")!;
const editorForwardButton = document.querySelector<HTMLButtonElement>("#editorForwardButton")!;
const editorLoadButton = document.querySelector<HTMLButtonElement>("#editorLoadButton")!;
const editorContent = document.querySelector<HTMLElement>("#editorContent")!;
const editorSaveButton = document.querySelector<HTMLButtonElement>("#editorSaveButton")!;
const editorRevisionSelect = document.querySelector<HTMLSelectElement>("#editorRevisionSelect")!;
const editorRestoreButton = document.querySelector<HTMLButtonElement>("#editorRestoreButton")!;
const editorMessage = document.querySelector<HTMLParagraphElement>("#editorMessage")!;
const editorDescription = document.querySelector<HTMLParagraphElement>("#editorDescription")!;
const editorLogsRefreshButton = document.querySelector<HTMLButtonElement>("#editorLogsRefreshButton")!;
const editorLogsExpandButton = document.querySelector<HTMLButtonElement>("#editorLogsExpandButton")!;
const editorLogsPanel = document.querySelector<HTMLElement>("#editorLogsPanel")!;
const editorLogsOutput = document.querySelector<HTMLElement>("#editorLogsOutput")!;
const editorLogsMessage = document.querySelector<HTMLParagraphElement>("#editorLogsMessage")!;
const editorLogsTitle = document.querySelector<HTMLElement>("#editorLogsTitle")!;
const aiAssistantLauncher = document.querySelector<HTMLButtonElement>("#aiAssistantLauncher")!;
const aiAssistantPanel = document.querySelector<HTMLElement>("#aiAssistantPanel")!;
const aiAssistantContext = document.querySelector<HTMLElement>("#aiAssistantContext")!;
const aiAssistantIncludeFile = document.querySelector<HTMLInputElement>("#aiAssistantIncludeFile")!;
const aiAssistantModel = document.querySelector<HTMLSelectElement>("#aiAssistantModel")!;
const aiModeChat = document.querySelector<HTMLButtonElement>("#aiModeChat")!;
const aiModeBuilder = document.querySelector<HTMLButtonElement>("#aiModeBuilder")!;
const aiBuilderView = document.querySelector<HTMLElement>("#aiBuilderView")!;
const aiAssistantQuota = document.querySelector<HTMLElement>("#aiAssistantQuota")!;
const aiAssistantMessages = document.querySelector<HTMLElement>("#aiAssistantMessages")!;
const aiAssistantForm = document.querySelector<HTMLFormElement>("#aiAssistantForm")!;
const aiAssistantInput = document.querySelector<HTMLTextAreaElement>("#aiAssistantInput")!;
const aiAssistantSendButton = document.querySelector<HTMLButtonElement>("#aiAssistantSendButton")!;
const aiAssistantSceneButton = document.querySelector<HTMLButtonElement>("#aiAssistantSceneButton")!;
const aiAssistantClearButton = document.querySelector<HTMLButtonElement>("#aiAssistantClearButton")!;
const aiAssistantMaximizeButton = document.querySelector<HTMLButtonElement>("#aiAssistantMaximizeButton")!;
const aiAssistantMinimizeButton = document.querySelector<HTMLButtonElement>("#aiAssistantMinimizeButton")!;

workbench.append(codeEditorPane, aiAssistantLauncher, aiAssistantPanel);
const objectCodeInput = document.querySelector<HTMLTextAreaElement>("#objectCodeInput")!;
const objectCodeMessage = document.querySelector<HTMLParagraphElement>("#objectCodeMessage")!;
const loadObjectCodeButton = document.querySelector<HTMLButtonElement>("#loadObjectCodeButton")!;
const applyObjectCodeButton = document.querySelector<HTMLButtonElement>("#applyObjectCodeButton")!;

let socket: WebSocket | null = null;
let configurationVersion = 0;
let editorToken = "";
let editorRevision = "";
let editorLogsLoading = false;
let currentImageUrl: string | null = null;
let lastFocusedElement: HTMLElement | null = null;
let isPaused = false;
let pendingPauseState: boolean | null = null;
let editorPreviewActive = false;
let draggedSceneAsset: string | null = null;
let previewCamera: {azimuth: number; elevation: number; distance: number; lookat: number[]} | null = null;
type RenderCamera = {position: number[]; forward: number[]; up: number[]; near: number; top: number; bottom: number; center: number};
let renderCamera: RenderCamera | null = null;
let selectedSceneAsset = -1;
let gizmoMode: "move" | "rotate" = "move";
let gizmoDrag: {pointerId: number; axis: number; startX: number; startY: number; position: number[]; rotation: number[]; direction: number[]} | null = null;
const activePointers = new Map<number, {x: number; y: number}>();
let cameraDrag: {pointerId: number; x: number; y: number; mode: "orbit" | "pan"} | null = null;
let pinchDistance: number | null = null;
let cameraGestureMoved = false;
let suppressSimulationClick = false;
type SimulationEngine = "isaaclab" | "mujoco";
type IsaacTask = string; // an id from the backend's task catalog
function isIsaacTask(value: unknown): value is IsaacTask {
    return isaacTask(value) !== undefined;
}
function isCellLabTask(task: unknown): boolean {
    return task === "cell_lab" || task === "cell_lab_incubator";
}
let cellLabInspectionReady = false;
let cellLabInspectionOpen = false;
let selectedSimulationEngine: SimulationEngine = "isaaclab";
let selectedIsaacTask: IsaacTask = "state";

function isaacTaskName(task: IsaacTask): string {
    return isaacTask(task)?.name ?? task;
}

const defaultConfiguration = {
    engine: "isaaclab" as SimulationEngine,
    taskId: "relocate",
    isaacTask: "state" as IsaacTask,
    robotFile: "relocate_clean.xml",
    policyFile: "policy_paul.pkl",
} as const;

const taskCatalog = {
    relocate: {
        name: "Adroit Relocation",
        robotPreset: "adroit-relocate",
        policyPreset: "dapg-relocate",
        robotFile: "relocate_clean.xml",
        policyFile: "policy_paul.pkl",
        interactive: true,
    },
    hammer: {
        name: "Adroit Hammer",
        robotPreset: "adroit-hammer",
        policyPreset: "dapg-hammer",
        robotFile: "DAPG_hammer.xml",
        policyFile: "hammer-v0.pickle",
        interactive: false,
    },
    door: {
        name: "Adroit Door",
        robotPreset: "adroit-door",
        policyPreset: "dapg-door",
        robotFile: "DAPG_door.xml",
        policyFile: "door-v0.pickle",
        interactive: false,
    },
    pen: {
        name: "Adroit Pen",
        robotPreset: "adroit-pen",
        policyPreset: "dapg-pen",
        robotFile: "DAPG_pen.xml",
        policyFile: "pen-v0.pickle",
        interactive: false,
    },
} as const;

type TaskId = keyof typeof taskCatalog;
type ObjectPart = {
    shape: "sphere" | "box" | "capsule" | "cylinder" | "ellipsoid";
    size: number[];
    position: number[];
    euler: number[];
    rgba: number[];
    mass: number;
};
type GeneratedObject = {
    name: string;
    summary: string;
    parts: ObjectPart[];
    generator?: string;
};
type SceneAsset = {
    id: string;
    asset: "box" | "sphere" | "cylinder" | "hammer" | "kuka_allegro";
    position: number[];
    rotation: number[];
    scale: number[];
    color: number[];
};
type SceneProposal = {name: string; summary: string; assets: SceneAsset[]; warnings: string[]};
type TrainingMetric = {
    iteration: number; reward_mean: number; reward_std: number; reward_min: number; reward_max: number;
    kl_distance: number; surrogate_improvement: number; vf_error_before: number; vf_error_after: number;
    success_rate: number; samples: number; seconds: number;
};
type BehaviorCloningMetric = {epoch: number; loss: number};
type TrainingRun = {
    id: string;
    status: {status: string; phase?: string; iteration?: number; error?: string; latest_checkpoint?: string; bc_epoch?: number; bc_epochs?: number; bc_loss?: number};
    config: {name?: string; engine?: SimulationEngine; isaac_task?: IsaacTask; iterations?: number; trajectories?: number; horizon?: number; num_envs?: number; seed?: number; demo_ids?: string[]; bc_epochs?: number};
    metrics: TrainingMetric[];
    bc_metrics?: BehaviorCloningMetric[];
    bc_validation?: {ee_rmse_m?: number; lifted?: boolean; steps?: number; demo_steps?: number};
    demo_ppo?: {variation_cm?: number; bc_loss?: number | null; critic_warmup?: boolean};
    checkpoints: string[];
};
type IsaacCheckpoint = {id: string; run_id: string; name: string; label: string; modified_at: number; deletable: boolean; trainable?: boolean; isaac_task?: IsaacTask};
type DemoRecord = {id: string; name: string; steps: number; duration: number; task?: string; user?: string};
let selectedTaskId: TaskId = defaultConfiguration.taskId;
let generatedObject: GeneratedObject | null = null;
let selectedTrainingRun = "";
let activeTrainingRun: TrainingRun | null = null;
let trainingControlPending = false;

function renderTrainingControls(): void {
    const paused = activeTrainingRun?.status.status === "paused";
    trainingStartButton.disabled = trainingControlPending || activeTrainingRun !== null || (selectedSimulationEngine === "isaaclab" && !isaacTask(selectedIsaacTask)?.trainable);
    trainingStopButton.disabled = trainingControlPending || activeTrainingRun === null;
    trainingCancelButton.disabled = trainingControlPending || activeTrainingRun === null;
    trainingStopButton.textContent = paused ? "Continue" : "Pause";
    trainingStopButton.dataset.action = paused ? "continue" : "pause";
    const label = document.querySelector<HTMLParagraphElement>("#trainingActiveRun")!;
    label.textContent = activeTrainingRun
        ? `Active process: ${activeTrainingRun.config.name || activeTrainingRun.id} · ${activeTrainingRun.config.engine || "mujoco"} · ${activeTrainingRun.status.status} · iteration ${activeTrainingRun.status.iteration ?? 0}. Pause / Continue and Cancel control this process${selectedTrainingRun !== activeTrainingRun.id ? "; the chart below shows a different historical run" : ""}. Cancel it before starting a new run; existing checkpoints are kept.`
        : "No active training process. You can start a new run.";
}
let trainingPollTimer: number | null = null;
type ChartRange = {minimum: number; maximum: number};
type TrainingChartState = {metrics: TrainingMetric[]; bcMetrics: BehaviorCloningMetric[]; bcLogRange: ChartRange; bcEpochs: number; rewardRange: ChartRange; lossRange: ChartRange; left: number; top: number; width: number; height: number};
let trainingChartState: TrainingChartState | null = null;
let activePolicyCheckpoint: string | null = null;
let availablePolicyCheckpoints: IsaacCheckpoint[] = [];
let availableDemos: DemoRecord[] = [];
let policyEvaluationDemos: DemoRecord[] = [];
let selectedDemoId = "";
let policyEvaluationActive = false;
const sceneAssetsByEngine: Record<SimulationEngine, SceneAsset[]> = {
    isaaclab: [{id: "training-cube", asset: "box", position: [0.45, 0, 0.035], rotation: [0, 0, 0], scale: [0.03, 0.03, 0.03], color: [0.15, 0.55, 0.95]}],
    mujoco: [{id: "training-cube", asset: "box", position: [0, 0, 0.035], rotation: [0, 0, 0], scale: [0.03, 0.03, 0.03], color: [0.15, 0.55, 0.95]}],
};
let sceneAssets = sceneAssetsByEngine[selectedSimulationEngine];
sceneUserInput.value = localStorage.getItem("mujocoweb-scene-user") || "Guest";
sceneAccountLabel.textContent = `User: ${sceneUserInput.value}`;

async function trainingRequest<T>(path: string, options?: RequestInit): Promise<T> {
    await refreshPublishedBackendUrl();
    const response = await fetch(backendHttpUrl(`/api/training${path}`), {
        ...options,
        headers: {"Content-Type": "application/json", ...(options?.headers ?? {})},
    });
    if (!response.ok) {
        let message = `Training request failed (${response.status}).`;
        try {
            const error = await response.json() as {detail?: string};
            if (error.detail) message = error.detail;
        } catch { /* Keep status message. */ }
        throw new Error(message);
    }
    return response.json() as Promise<T>;
}

function chartRange(values: number[]): ChartRange {
    if (!values.length) return {minimum: 0, maximum: 1};
    const minimum = Math.min(...values);
    const maximum = Math.max(...values);
    const padding = maximum === minimum ? Math.max(Math.abs(maximum) * 0.08, 0.5) : (maximum - minimum) * 0.08;
    return {minimum: minimum - padding, maximum: maximum + padding};
}

function chartY(value: number, range: ChartRange, top: number, height: number): number {
    return top + height - (value - range.minimum) / (range.maximum - range.minimum) * height;
}

function chartPoints(values: number[], range: ChartRange, left: number, top: number, width: number, height: number): string {
    if (!values.length) return "";
    return values.map((value, index) => {
        const x = left + (values.length === 1 ? width / 2 : index * width / (values.length - 1));
        const y = chartY(value, range, top, height);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(" ");
}

function formatChartValue(value: number): string {
    const absolute = Math.abs(value);
    if (absolute >= 1000 || (absolute > 0 && absolute < 0.01)) return value.toExponential(1);
    if (absolute >= 100) return value.toFixed(0);
    if (absolute >= 10) return value.toFixed(1);
    return value.toFixed(2);
}

function chartTicks(range: ChartRange, x: number, anchor: "start" | "end", color: string): string {
    return Array.from({length: 5}, (_, index) => {
        const ratio = index / 4;
        const value = range.maximum - ratio * (range.maximum - range.minimum);
        const y = 22 + ratio * 164;
        return `<text x="${x}" y="${(y + 4).toFixed(1)}" text-anchor="${anchor}" fill="${color}" font-size="10">${formatChartValue(value)}</text>`;
    }).join("");
}

function sampleTrainingMetrics(metrics: TrainingMetric[], maximum = 160): TrainingMetric[] {
    if (metrics.length <= maximum) return metrics;
    return Array.from({length: maximum}, (_, index) => {
        const sourceIndex = Math.round(index * (metrics.length - 1) / (maximum - 1));
        return metrics[sourceIndex];
    });
}

function chartMarkers(points: string[], radius: number, color: string): string {
    const visiblePoints = points.length <= 60
        ? points
        : [points[0], points.at(-1)!];
    return visiblePoints.map((point) => {
        const [x, y] = point.split(",");
        return `<circle cx="${x}" cy="${y}" r="${radius}" fill="${color}"/>`;
    }).join("");
}

function renderTrainingRun(run: TrainingRun | null): void {
    const guidance = document.querySelector<HTMLElement>("#trainingDemoGuidance")!;
    const demoPpo = run?.demo_ppo;
    guidance.hidden = demoPpo?.variation_cm == null;
    if (demoPpo?.variation_cm != null) guidance.textContent = `Demo-guided PPO · ${demoPpo.critic_warmup ? "Critic warmup; BC actor held fixed" : "Demo imitation remains active"} · Object XY variation ±${demoPpo.variation_cm.toFixed(2)} cm${demoPpo.bc_loss != null ? ` · PPO-stage BC loss ${demoPpo.bc_loss.toFixed(5)}` : ""}`;
    const imitationResult = document.querySelector<HTMLElement>("#trainingImitationResult")!;
    const validation = run?.bc_validation;
    imitationResult.hidden = validation?.ee_rmse_m == null;
    if (validation?.ee_rmse_m != null) imitationResult.textContent = `BC physics test · Gripper trajectory error ${(validation.ee_rmse_m * 100).toFixed(2)} cm · Lift ${validation.lifted ? "successful" : "not yet successful"} · ${validation.steps}/${validation.demo_steps} steps`;
    if (!run) {
        trainingStatus.textContent = "Idle";
        trainingIteration.textContent = "0 / 0";
        trainingReward.textContent = "—";
        trainingLoss.textContent = "—";
        trainingCheckpoints.textContent = "None yet";
        trainingChart.innerHTML = `<text x="320" y="112" text-anchor="middle" fill="#71717a" font-size="15">Metrics appear after the first iteration</text>`;
        renderTrainingControls();
        trainingChartState = null;
        return;
    }
    const state = run.status.status;
    const imitation = run.status.phase === "behavior_cloning";
    const latest = run.metrics.at(-1);
    trainingStatus.textContent = imitation ? "Imitation" : state[0]?.toUpperCase() + state.slice(1);
    trainingIteration.textContent = imitation
        ? `${run.status.bc_epoch ?? 0} / ${run.status.bc_epochs ?? run.config.bc_epochs ?? "—"} BC`
        : `${run.status.iteration ?? run.metrics.length} / ${run.config.iterations ?? "—"}`;
    trainingReward.textContent = imitation ? "—" : latest ? latest.reward_mean.toFixed(3) : "—";
    trainingLoss.textContent = imitation && run.status.bc_loss != null
        ? run.status.bc_loss.toFixed(5)
        : latest ? latest.vf_error_after.toFixed(4) : "—";
    trainingLossLabel.textContent = imitation ? "BC loss" : selectedSimulationEngine === "isaaclab" ? "Value loss" : "VF error";
    renderTrainingControls();
    trainingCheckpoints.textContent = run.checkpoints.length ? run.checkpoints.join(" · ") : "None yet";
    if (imitation) trainingMessage.textContent = "Learning the selected demonstration actions first; PPO fine-tuning starts automatically afterwards.";
    if (run.status.error) trainingMessage.textContent = run.status.error;
    const plottedMetrics = sampleTrainingMetrics(run.metrics);
    const plottedBcMetrics = run.bc_metrics ?? [];
    const rewards = plottedMetrics.map((metric) => metric.reward_mean);
    const losses = plottedMetrics.map((metric) => metric.vf_error_after);
    const rewardRange = chartRange(rewards);
    const lossRange = chartRange(losses);
    const bcLogValues = plottedBcMetrics.map((metric) => Math.log10(Math.max(metric.loss, 1e-12)));
    const bcLogRange = chartRange(bcLogValues);
    const plot = {left: 72, top: 22, width: 486, height: 164};
    trainingChartState = plottedMetrics.length || plottedBcMetrics.length
        ? {metrics: plottedMetrics, bcMetrics: plottedBcMetrics, bcLogRange, bcEpochs: run.config.bc_epochs ?? plottedBcMetrics.at(-1)?.epoch ?? 0, rewardRange, lossRange, ...plot} : null;
    const rewardPoints = chartPoints(rewards, rewardRange, plot.left, plot.top, plot.width, plot.height).split(" ").filter(Boolean);
    const lossPoints = chartPoints(losses, lossRange, plot.left, plot.top, plot.width, plot.height).split(" ").filter(Boolean);
    const bcPoints = chartPoints(bcLogValues, bcLogRange, plot.left, plot.top, plot.width, plot.height).split(" ").filter(Boolean);
    const firstIteration = plottedMetrics[0]?.iteration ?? 0;
    const lastIteration = plottedMetrics.at(-1)?.iteration ?? 0;
    trainingChart.innerHTML = `
      <path d="M72 22V186H558V22" fill="none" stroke="#3f3f46" stroke-width="1"/>
      <path d="M72 22H558M72 63H558M72 104H558M72 145H558M72 186H558" fill="none" stroke="#27272a" stroke-width="1"/>
      ${chartTicks(rewardRange, 64, "end", "#a3e635")}
      ${chartTicks(lossRange, 566, "start", "#60a5fa")}
      <text x="14" y="104" text-anchor="middle" fill="#a3e635" font-size="10" transform="rotate(-90 14 104)">Mean reward</text>
      <text x="628" y="104" text-anchor="middle" fill="#60a5fa" font-size="10" transform="rotate(90 628 104)">VF loss</text>
      <polyline points="${rewardPoints.join(" ")}" fill="none" stroke="#a3e635" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      ${chartMarkers(rewardPoints, 4, "#a3e635")}
      <polyline points="${lossPoints.join(" ")}" fill="none" stroke="#60a5fa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      ${chartMarkers(lossPoints, 3, "#60a5fa")}
      <polyline points="${bcPoints.join(" ")}" fill="none" stroke="#c084fc" stroke-width="2.5" stroke-dasharray="5 4" stroke-linecap="round" stroke-linejoin="round"/>
      ${chartMarkers(bcPoints, 3, "#c084fc")}
      <text x="72" y="210" fill="#71717a" font-size="12">Iteration ${firstIteration}</text>
      <text x="558" y="210" text-anchor="end" fill="#71717a" font-size="12">${lastIteration}</text>
      ${plottedBcMetrics.length ? `<text x="315" y="16" text-anchor="middle" fill="#c084fc" font-size="10">BC epoch ${plottedBcMetrics[0].epoch} → ${plottedBcMetrics.at(-1)!.epoch} · ${formatChartValue(plottedBcMetrics.at(-1)!.loss)}</text>` : ""}
      <g id="trainingChartHover" visibility="hidden" pointer-events="none">
        <line id="trainingChartHoverLine" y1="22" y2="186" stroke="#d4d4d8" stroke-width="1" stroke-dasharray="3 3" opacity=".7"/>
        <circle id="trainingChartRewardPoint" r="5" fill="#a3e635" stroke="#09090b" stroke-width="2"/>
        <circle id="trainingChartLossPoint" r="4" fill="#60a5fa" stroke="#09090b" stroke-width="2"/>
        <circle id="trainingChartBcPoint" r="5" fill="#c084fc" stroke="#09090b" stroke-width="2" visibility="hidden"/>
        <g id="trainingChartTooltip"><rect width="166" height="48" rx="6" fill="#18181b" stroke="#52525b"/><text id="trainingChartTooltipIteration" x="9" y="16" fill="#d4d4d8" font-size="11"></text><text id="trainingChartTooltipValues" x="9" y="35" fill="#f4f4f5" font-size="11"></text></g>
      </g>`;
}

trainingChart.addEventListener("pointermove", (event) => {
    const state = trainingChartState;
    if (!state) return;
    const bounds = trainingChart.getBoundingClientRect();
    const svgX = (event.clientX - bounds.left) * 640 / bounds.width;
    const relative = Math.max(0, Math.min(1, (svgX - state.left) / state.width));
    const svgY = (event.clientY - bounds.top) * 220 / bounds.height;
    const bcIndex = Math.round(relative * (state.bcMetrics.length - 1));
    const bcMetric = state.bcMetrics[bcIndex];
    const bcY = bcMetric ? chartY(Math.log10(Math.max(bcMetric.loss, 1e-12)), state.bcLogRange, state.top, state.height) : Infinity;
    const index = Math.round(relative * (state.metrics.length - 1));
    const metric = state.metrics[index];
    const useBc = Boolean(bcMetric) && (!metric || Math.abs(svgY - bcY) < Math.min(
        Math.abs(svgY - chartY(metric.reward_mean, state.rewardRange, state.top, state.height)),
        Math.abs(svgY - chartY(metric.vf_error_after, state.lossRange, state.top, state.height)),
    ));
    const bcPoint = trainingChart.querySelector<SVGCircleElement>("#trainingChartBcPoint");
    if (useBc && bcPoint) {
        const x = state.left + (state.bcMetrics.length === 1 ? state.width / 2 : bcIndex * state.width / (state.bcMetrics.length - 1));
        const hover = trainingChart.querySelector<SVGGElement>("#trainingChartHover")!;
        const line = trainingChart.querySelector<SVGLineElement>("#trainingChartHoverLine")!;
        line.setAttribute("x1", String(x)); line.setAttribute("x2", String(x));
        bcPoint.setAttribute("cx", String(x)); bcPoint.setAttribute("cy", String(bcY));
        bcPoint.setAttribute("visibility", "visible");
        trainingChart.querySelector("#trainingChartRewardPoint")?.setAttribute("visibility", "hidden");
        trainingChart.querySelector("#trainingChartLossPoint")?.setAttribute("visibility", "hidden");
        trainingChart.querySelector("#trainingChartTooltip")!.setAttribute("transform", `translate(${x > 390 ? x - 174 : x + 8} ${Math.max(24, Math.min(136, bcY - 24))})`);
        trainingChart.querySelector("#trainingChartTooltipIteration")!.textContent = `BC epoch ${bcMetric.epoch} / ${state.bcEpochs}`;
        trainingChart.querySelector("#trainingChartTooltipValues")!.textContent = `BC loss ${bcMetric.loss.toPrecision(6)}`;
        hover.setAttribute("visibility", "visible");
        return;
    }
    if (!metric) return;
    bcPoint?.setAttribute("visibility", "hidden");
    trainingChart.querySelector("#trainingChartRewardPoint")?.setAttribute("visibility", "visible");
    trainingChart.querySelector("#trainingChartLossPoint")?.setAttribute("visibility", "visible");
    const x = state.left + (state.metrics.length === 1 ? state.width / 2 : index * state.width / (state.metrics.length - 1));
    const rewardY = chartY(metric.reward_mean, state.rewardRange, state.top, state.height);
    const lossY = chartY(metric.vf_error_after, state.lossRange, state.top, state.height);
    const hover = trainingChart.querySelector<SVGGElement>("#trainingChartHover");
    const line = trainingChart.querySelector<SVGLineElement>("#trainingChartHoverLine");
    const rewardPoint = trainingChart.querySelector<SVGCircleElement>("#trainingChartRewardPoint");
    const lossPoint = trainingChart.querySelector<SVGCircleElement>("#trainingChartLossPoint");
    const tooltip = trainingChart.querySelector<SVGGElement>("#trainingChartTooltip");
    const iterationText = trainingChart.querySelector<SVGTextElement>("#trainingChartTooltipIteration");
    const valuesText = trainingChart.querySelector<SVGTextElement>("#trainingChartTooltipValues");
    if (!hover || !line || !rewardPoint || !lossPoint || !tooltip || !iterationText || !valuesText) return;
    line.setAttribute("x1", String(x)); line.setAttribute("x2", String(x));
    rewardPoint.setAttribute("cx", String(x)); rewardPoint.setAttribute("cy", String(rewardY));
    lossPoint.setAttribute("cx", String(x)); lossPoint.setAttribute("cy", String(lossY));
    tooltip.setAttribute("transform", `translate(${x > 390 ? x - 174 : x + 8} ${Math.max(24, Math.min(136, rewardY - 24))})`);
    iterationText.textContent = `Iteration ${metric.iteration}`;
    valuesText.textContent = `Reward ${formatChartValue(metric.reward_mean)} · Loss ${formatChartValue(metric.vf_error_after)}`;
    hover.setAttribute("visibility", "visible");
});
trainingChart.addEventListener("pointerleave", () => trainingChart.querySelector("#trainingChartHover")?.setAttribute("visibility", "hidden"));

async function refreshTrainingRuns(preferred = selectedTrainingRun): Promise<void> {
    try {
        const result = await trainingRequest<{runs: TrainingRun[]; active_run?: TrainingRun | null}>(`/runs?engine=${selectedSimulationEngine}${selectedSimulationEngine === "isaaclab" ? `&isaac_task=${selectedIsaacTask}` : ""}`);
        activeTrainingRun = result.active_run ?? result.runs.find((run) => ["starting", "training", "paused"].includes(run.status.status)) ?? null;
        if (activeTrainingRun && !result.runs.some((run) => run.id === activeTrainingRun!.id)) result.runs.unshift(activeTrainingRun);
        trainingRunSelect.replaceChildren();
        if (!result.runs.length) {
            trainingRunSelect.append(new Option("No runs yet", ""));
            selectedTrainingRun = "";
            renderTrainingRun(null);
            return;
        }
        for (const run of result.runs) {
            const checkpointCount = run.checkpoints.length;
            const checkpointLabel = `${checkpointCount} checkpoint${checkpointCount === 1 ? "" : "s"}`;
            trainingRunSelect.append(new Option(
                `${run.config.name || run.id} · ${run.status.status} · ${checkpointLabel}`,
                run.id,
            ));
        }
        const run = result.runs.find((item) => item.id === preferred) ?? activeTrainingRun ?? result.runs[0];
        selectedTrainingRun = run.id;
        trainingRunSelect.value = run.id;
        renderTrainingRun(run);
        if (selectedSimulationEngine === "isaaclab" && run.checkpoints.length) void refreshCheckpoints();
    } catch (error) {
        trainingMessage.textContent = error instanceof Error ? error.message : "Could not load training runs.";
    }
}

async function refreshCheckpoints(): Promise<void> {
    if (selectedSimulationEngine !== "isaaclab") return;
    const playbackValue = checkpointSelect.value;
    const resumeValue = trainingResumeSelect.value;
    try {
        const result = await trainingRequest<{checkpoints: IsaacCheckpoint[]; selected?: string | null}>(`/checkpoints?isaac_task=${selectedIsaacTask}`);
        activePolicyCheckpoint = result.selected ?? null;
        availablePolicyCheckpoints = result.checkpoints;
        const options = result.checkpoints.map((checkpoint) => {
            const option = new Option(checkpoint.label, checkpoint.id);
            option.dataset.deletable = String(checkpoint.deletable);
            return option;
        });
        checkpointSelect.replaceChildren(new Option(selectedIsaacTask === "rack_five" ? "Scene preview (no policy)" : "Scripted preview", ""), ...options.map((option) => option.cloneNode(true) as HTMLOptionElement));
        trainingResumeSelect.replaceChildren(new Option("From scratch", ""), ...options.filter((_, index) => result.checkpoints[index].trainable !== false));
        checkpointSelect.value = playbackValue || result.selected || "";
        if (!checkpointSelect.value && playbackValue) checkpointSelect.value = result.selected ?? "";
        trainingResumeSelect.value = resumeValue;
        checkpointLoadButton.disabled = false;
        renderCheckpointMenu();
        renderPolicyEvaluationOptions();
        void refreshCheckpointDemonstrations();
    } catch (error) {
        checkpointLoadButton.disabled = true;
        trainingMessage.textContent = error instanceof Error ? error.message : "Could not load checkpoints.";
    }
}

function setCheckpointMenuOpen(open: boolean): void {
    checkpointMenu.hidden = !open;
    checkpointMenuButton.setAttribute("aria-expanded", String(open));
}

function choosePolicyCheckpoint(checkpoint: string): void {
    checkpointSelect.value = checkpoint;
    renderCheckpointMenu();
    setCheckpointMenuOpen(false);
}

function renderCheckpointMenu(): void {
    checkpointMenu.replaceChildren();
    const entries: Array<IsaacCheckpoint | null> = [null, ...availablePolicyCheckpoints];
    for (const checkpoint of entries) {
        const id = checkpoint?.id ?? "";
        const row = document.createElement("div");
        row.className = "checkpoint-menu-row";
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(checkpointSelect.value === id));

        const select = document.createElement("button");
        select.type = "button";
        select.className = "checkpoint-menu-choice";
        select.textContent = checkpoint?.label ?? (selectedIsaacTask === "rack_five" ? "Scene preview (no policy)" : "Scripted preview");
        select.title = select.textContent;
        select.addEventListener("click", () => choosePolicyCheckpoint(id));
        row.append(select);

        if (checkpoint) {
            const remove = document.createElement("button");
            const active = checkpoint.id === activePolicyCheckpoint;
            remove.type = "button";
            remove.className = "checkpoint-menu-delete";
            remove.textContent = "🗑";
            remove.setAttribute("aria-label", `Delete ${checkpoint.label}`);
            remove.title = active ? "Load another policy before deleting this checkpoint" : "Delete checkpoint";
            remove.disabled = !checkpoint.deletable || active;
            remove.addEventListener("click", (event) => {
                event.stopPropagation();
                void deletePolicyCheckpoint(checkpoint.id);
            });
            row.append(remove);
        } else {
            const spacer = document.createElement("span");
            spacer.className = "checkpoint-menu-delete-spacer";
            row.append(spacer);
        }
        checkpointMenu.append(row);
    }
    checkpointMenuLabel.textContent = checkpointSelect.selectedOptions[0]?.textContent ?? "Scripted preview";
}

async function deletePolicyCheckpoint(checkpoint: string): Promise<void> {
    const item = availablePolicyCheckpoints.find((candidate) => candidate.id === checkpoint);
    const label = item?.label ?? checkpoint;
    if (!window.confirm(`Delete checkpoint “${label}”? This cannot be undone.`)) return;
    try {
        await trainingRequest("/checkpoints", {
            method: "DELETE",
            body: JSON.stringify({checkpoint}),
        });
        availablePolicyCheckpoints = availablePolicyCheckpoints.filter((candidate) => candidate.id !== checkpoint);
        if (checkpointSelect.value === checkpoint) checkpointSelect.value = activePolicyCheckpoint ?? "";
        renderCheckpointMenu();
        trainingMessage.textContent = `Deleted ${label}. Historical reference policies remain protected.`;
        await refreshTrainingRuns();
    } catch (error) {
        trainingMessage.textContent = error instanceof Error ? error.message : "Could not delete checkpoint.";
        await refreshCheckpoints();
    }
}

async function loadPolicyCheckpoint(): Promise<void> {
    checkpointLoadButton.disabled = true;
    const checkpoint = checkpointSelect.value || null;
    setStatus(checkpoint ? "Loading trained policy — Isaac Lab is restarting…" : "Returning to scripted preview…", "connecting");
    try {
        const selection = await trainingRequest<{hot_swap?: boolean; estimated_seconds?: number}>("/checkpoints/select", {
            method: "POST",
            body: JSON.stringify({checkpoint}),
        });
        captureEvent("policy_checkpoint_loaded", {checkpoint: checkpoint ? "trained" : "scripted"});
        const startedAt = Date.now();
        if (selection.hot_swap) {
            setStatus("Switching policy live — scene and camera stay loaded…", "connecting");
        } else {
            startButton.disabled = true;
            resetCameraButton.disabled = true;
            simulationImage.classList.remove("visible");
            placeholder.classList.remove("hidden");
            setSimulationWait({title: "Loading the policy", reason: "Isaac Lab has to restart for this policy.", since: startedAt,
                seconds: expected("sim:policy", selection.estimated_seconds ?? 45), learn: "sim:policy"});
            const previous = socket;
            socket = null;
            previous?.close(1000, "Loading Isaac policy checkpoint");
        }
        const deadline = Date.now() + 180_000;
        while (Date.now() < deadline) {
            const result = await trainingRequest<{
                selected?: string | null;
                worker?: {status?: string; checkpoint?: string | null; error?: string};
            }>("/checkpoints/status");
            const expected = checkpoint ?? null;
            if (result.worker?.status === "ready" && (result.worker.checkpoint ?? null) === expected) {
                activePolicyCheckpoint = expected;
                renderCheckpointMenu();
                renderPolicyEvaluationOptions();
                void refreshCheckpointDemonstrations();
                if (selection.hot_swap) {
                    setStatus("Trained policy active", "connected");
                } else {
                    connectToSimulation(false, true);
                }
                return;
            }
            if (result.worker?.status === "failed" || result.worker?.status === "error") {
                throw new Error(result.worker.error || "Isaac Lab could not load the policy.");
            }
            if (!selection.hot_swap) {
                setStatus("Loading Isaac policy…", "connecting");
            }
            await new Promise((resolve) => window.setTimeout(resolve, 1500));
        }
        throw new Error("Isaac Lab did not become ready within three minutes.");
    } catch (error) {
        setStatus(error instanceof Error ? error.message : "Could not load policy checkpoint.", "error");
        placeholderMessage.textContent = "Policy loading failed. Choose a checkpoint and try again.";
    } finally {
        checkpointLoadButton.disabled = false;
    }
}

async function selectIsaacTask(task: IsaacTask): Promise<void> {
    const previous = selectedIsaacTask;
    selectedIsaacTask = task;
    policyEvaluationActive = false;
    isaacTaskSelect.disabled = true;
    resetSimulationForConfiguration();
    applyConfiguration();
    setStatus(`Switching to ${isaacTaskName(task)}…`, "connecting");
    const switching = {title: `Switching to ${isaacTaskName(task)}`, since: Date.now()};
    setSimulationWait({...switching, reason: "Isaac Lab is building the scene of this task.", seconds: expected(`sim:switch:${task}`, 8), learn: `sim:switch:${task}`});
    try {
        const switchResult = await trainingRequest<{task: IsaacTask; restarting: boolean}>("/isaac-task", {
            method: "POST",
            body: JSON.stringify({task}),
        });
        if (switchResult.restarting) {
            setSimulationWait({...switching, reason: "Isaac Lab was not running, so it has to start completely first.", seconds: expected("sim:restart", 45), learn: "sim:restart"});
        }
        const deadline = Date.now() + 180_000;
        while (Date.now() < deadline) {
            const result = await trainingRequest<{task: IsaacTask; worker?: {status?: string; task?: IsaacTask; error?: string}}>("/isaac-task");
            if (result.worker?.status === "ready" && result.worker.task === task) {
                activePolicyCheckpoint = null;
                selectedTrainingRun = "";
                await refreshCheckpoints();
                if (!trainingPanel.hidden) await refreshTrainingRuns();
                setStatus(`${isaacTaskName(task)} ready`, "connected");
                connectToSimulation(false, true);
                return;
            }
            if (result.worker?.status === "failed" || result.worker?.status === "error") {
                throw new Error(result.worker.error || "Isaac Lab could not start the selected task.");
            }
            await new Promise((resolve) => window.setTimeout(resolve, 400));
        }
        throw new Error("Isaac Lab did not become ready within three minutes.");
    } catch (error) {
        selectedIsaacTask = previous;
        isaacTaskSelect.value = previous;
        applyConfiguration();
        setStatus(error instanceof Error ? error.message : "Could not switch Isaac task.", "error");
    } finally {
        isaacTaskSelect.disabled = false;
    }
}

function setTrainingOpen(open: boolean): void {
    trainingPanel.hidden = !open;
    trainingButton.setAttribute("aria-expanded", String(open));
    if (open) {
        void refreshTrainingRuns();
        void refreshCheckpoints();
        void refreshDemos();
        if (trainingPollTimer === null) trainingPollTimer = window.setInterval(() => void refreshTrainingRuns(), 3000);
    } else if (trainingPollTimer !== null) {
        window.clearInterval(trainingPollTimer);
        trainingPollTimer = null;
    }
}

function updateTrainingUi(): void {
    const usesIsaac = selectedSimulationEngine === "isaaclab";
    trainingEngineLabel.textContent = usesIsaac ? "NVIDIA Isaac Lab · RSL-RL PPO" : "MuJoCo · DAPG";
    trainingSafety.textContent = usesIsaac
        ? selectedIsaacTask === "cell_lab_incubator"
            ? "Physical tube pickup and loading in the cell culture laboratory. Automatic outer/glass doors and IK reference (not neural); playback only. Existing training tasks remain available."
        : selectedIsaacTask === "cell_lab"
            ? "Separate cell culture laboratory with a physical Cube Lift IK reference (not neural). Background lab props are fixed for this first version; the existing training tasks remain available."
        : selectedIsaacTask === "incubator"
            ? "Physical grasp + IK reference with automatic door: playback only, not a trained neural policy. Existing learning tasks are unchanged."
        : selectedIsaacTask === "rack_five"
            ? "Separate scene preview: five movable tubes seated in a twelve-hole rack. No learning objective or autonomous policy is defined yet."
        : selectedIsaacTask === "rack_vision"
            ? "RGB-D marker perception + IK reference, playback only. Object/rack poses are estimated from images, not simulator state. Use the original upright insertion task for PPO/BC."
        : selectedIsaacTask === "rack_insert"
            ? "Upright tube insertion: a contact-aware IK reference is available in Load policy (not a neural policy). Record demos or train a separate PPO/BC policy; existing checkpoints are preserved."
        : selectedIsaacTask === "graspgen"
            ? "Pretrained NVIDIA GraspGenX grasp predictions + Isaac Lula IK. Playback only; select Stage 1 Lift Test Tube for PPO/BC training. This is not GEN-1.5 or an end-to-end learned arm policy."
        : selectedIsaacTask === "vision"
            ? "Trains the separate Franka Vision task with a noisy pose-estimator proxy. Playback triangulates XYZ from real stereo camera pixels; existing State policies remain compatible."
            : selectedIsaacTask === "labware_lift"
                ? "Trains a separate first-stage task: reach, grasp, and lift the test tube. Placement and cube checkpoints remain untouched."
            : selectedIsaacTask === "labware"
                ? "Trains the separate Franka test-tube placement task with parallel GPU environments. Cube checkpoints and environments remain untouched."
                : selectedIsaacTask !== "state"
                ? `${isaacTaskName(selectedIsaacTask)}: ${isaacTask(selectedIsaacTask)?.detail ?? ""}`
                : "Runs the official Franka Cube Lift trainer headlessly on the GPU. Checkpoints are isolated from the live viewer and Vision policies."
        : "Fine-tunes a private copy of the stable Relocate checkpoint. The reference checkpoint is never overwritten.";
    trainingTrajectoriesLabel.hidden = usesIsaac;
    trainingHorizonLabel.hidden = usesIsaac;
    trainingEnvironmentsLabel.hidden = !usesIsaac;
    trainingResumeLabel.hidden = !usesIsaac;
    trainingDemosLabel.hidden = !usesIsaac;
    trainingBcEpochsLabel.hidden = !usesIsaac;
    if (usesIsaac) trainingIterations.removeAttribute("max");
    else trainingIterations.max = "25";
    if (!usesIsaac && Number(trainingIterations.value) > 25) trainingIterations.value = "10";
    trainingStartButton.textContent = usesIsaac ? "Start Isaac training" : "Start new training run";
    trainingLossLabel.textContent = usesIsaac ? "Value loss" : "VF error";
    trainingMessage.textContent = usesIsaac
        ? isCellLabTask(selectedIsaacTask) ? "Laboratory reference is playback-only; Reset repeats the task. Existing learning tasks remain available." : selectedIsaacTask === "incubator" ? "Incubator loading reference is playback-only; Reset repeats the physical sequence." : selectedIsaacTask === "rack_five" ? "Five-tube scene preview; training is not configured yet." : selectedIsaacTask === "rack_vision" ? "Vision reference is playback-only." : selectedIsaacTask === "graspgen" ? "Pretrained pickup is playback-only; no training needed." : "Ready for isolated GPU training with parallel environments."
        : "Ready to create an isolated training run.";
    renderTrainingDemoOptions();
    renderTrainingControls();
}

async function openIsaacDesktop(): Promise<void> {
    isaacDesktopButton.disabled = true;
    setStatus("Opening Isaac Lab on this computer…", "connecting");
    try {
        const result = await trainingRequest<{status: string; estimated_seconds?: number}>("/isaac-desktop", {method: "POST"});
        setStatus(result.status === "running" ? "Isaac Lab Desktop is already open" : "Isaac Lab Desktop is starting — about 30 seconds", "connected");
    } catch (error) {
        setStatus(error instanceof Error ? error.message : "Could not open Isaac Lab Desktop.", "error");
    } finally {
        window.setTimeout(() => { isaacDesktopButton.disabled = selectedSimulationEngine !== "isaaclab"; }, 3000);
    }
}

async function startTraining(): Promise<void> {
    trainingStartButton.disabled = true;
    trainingMessage.textContent = selectedSimulationEngine === "isaaclab"
        ? "Starting Isaac Lab headlessly; its first GPU startup can take a little while…"
        : "Starting an isolated DAPG process…";
    try {
        const selectedDemoIds = selectedSimulationEngine === "isaaclab"
            ? Array.from(trainingDemosSelect.selectedOptions, (option) => option.value)
            : [];
        const run = await trainingRequest<TrainingRun>("/start", {
            method: "POST",
            body: JSON.stringify({
                engine: selectedSimulationEngine,
                user: sceneUserInput.value.trim() || "Guest",
                name: trainingName.value.trim() || null,
                iterations: Number(trainingIterations.value),
                trajectories: Number(trainingTrajectories.value),
                horizon: Number(trainingHorizon.value),
                num_envs: Number(trainingEnvironments.value),
                resume_checkpoint: selectedSimulationEngine === "isaaclab" ? trainingResumeSelect.value || null : null,
                isaac_task: selectedIsaacTask,
                demo_ids: selectedDemoIds,
                bc_epochs: Number(trainingBcEpochs.value),
                seed: Number(trainingSeed.value),
            }),
        });
        selectedTrainingRun = run.id;
        captureEvent("training_started", {
            engine: selectedSimulationEngine,
            iterations: Number(trainingIterations.value),
            environments: selectedSimulationEngine === "isaaclab" ? Number(trainingEnvironments.value) : null,
            resumed: selectedSimulationEngine === "isaaclab" && Boolean(trainingResumeSelect.value),
            isaac_task: selectedSimulationEngine === "isaaclab" ? selectedIsaacTask : null,
            demonstrations: selectedDemoIds.length,
        });
        trainingMessage.textContent = `Training ${run.id} started. You may close this panel; the backend continues.`;
        await refreshTrainingRuns(run.id);
    } catch (error) {
        trainingMessage.textContent = error instanceof Error ? error.message : "Could not start training.";
        await refreshTrainingRuns();
    }
}

async function stopTraining(): Promise<void> {
    if (!activeTrainingRun || trainingControlPending) return;
    const runId = activeTrainingRun.id;
    const continuing = trainingStopButton.dataset.action === "continue";
    trainingControlPending = true;
    renderTrainingControls();
    trainingMessage.textContent = continuing ? "Continuing the same training process and learning curve…" : "Pausing the training process with its current GPU and optimizer state…";
    try {
        const action = continuing ? "continue" : "stop";
        const run = await trainingRequest<TrainingRun>(`/runs/${encodeURIComponent(runId)}/${action}`, {method: "POST"});
        activeTrainingRun = run;
        selectedTrainingRun = run.id;
        renderTrainingRun(run);
        trainingMessage.textContent = continuing ? "Training continued. New iterations will extend the existing curve." : "Training paused. Its exact process state is retained; press Continue to resume.";
    } catch (error) {
        trainingMessage.textContent = error instanceof Error ? error.message : `Could not ${continuing ? "continue" : "pause"} training.`;
    } finally {
        trainingControlPending = false;
        await refreshTrainingRuns();
    }
}

async function cancelTraining(): Promise<void> {
    if (!activeTrainingRun || trainingControlPending) return;
    const runId = activeTrainingRun.id;
    if (!window.confirm(`Cancel active training "${activeTrainingRun.config.name || runId}"? Existing metrics and checkpoints will be kept, but the in-memory optimizer state will be lost.`)) return;
    trainingControlPending = true;
    renderTrainingControls();
    trainingMessage.textContent = "Cancelling the training process and preserving its checkpoints…";
    try {
        const run = await trainingRequest<TrainingRun>(`/runs/${encodeURIComponent(runId)}/cancel`, {method: "POST"});
        activeTrainingRun = null;
        selectedTrainingRun = run.id;
        renderTrainingRun(run);
        trainingMessage.textContent = "Training cancelled. Existing checkpoints were kept; you can start a new run now.";
        await refreshCheckpoints();
    } catch (error) {
        trainingMessage.textContent = error instanceof Error ? error.message : "Could not cancel training.";
    } finally {
        trainingControlPending = false;
        await refreshTrainingRuns();
    }
}

function setSceneAccountMessage(message: string): void {
    sceneAccountMessage.textContent = message;
}

function setSceneAccountOpen(open: boolean): void {
    sceneAccountPanel.hidden = !open;
    sceneAccountButton.setAttribute("aria-expanded", String(open));
}

function renderSceneDraft(): void {
    sceneDraft.textContent = sceneAssets.map((item) => `${item.asset} · position ${item.position.join(", ")} · rotation ${item.rotation.join(", ")}° · scale ${item.scale.join(", ")} · color ${item.color.join(", ")}`).join("\n");
}

function activateEngineScene(engine: SimulationEngine): void {
    sceneAssets = sceneAssetsByEngine[engine];
    selectedSceneAsset = -1;
    closeSceneContextMenu();
    sceneHoverIndicator.hidden = true;
    renderSceneDraft();
    renderSceneGizmo();
}

function addSceneAsset(asset: string, position = [0.05 * (sceneAssets.length + 1), 0, 0.04]) {
    const index = sceneAssets.length + 1;
    const supportedAsset = (["box", "sphere", "cylinder", "hammer", "kuka_allegro"].includes(asset) ? asset : "box") as SceneAsset["asset"];
    const item: SceneAsset = {
        id: `${supportedAsset}-${index}`,
        asset: supportedAsset,
        position: supportedAsset === "kuka_allegro" ? [-0.35, 0, 0] : position,
        rotation: [0, 0, 0],
        scale: ["hammer", "kuka_allegro"].includes(supportedAsset) ? [1, 1, 1] : [0.04, 0.04, 0.04],
        color: supportedAsset === "sphere" ? [0.95, 0.35, 0.18] : supportedAsset === "cylinder" ? [0.35, 0.8, 0.35] : [0.15, 0.55, 0.95],
    };
    sceneAssets.push(item);
    renderSceneDraft();
    return item;
}

function sceneUser(): string | null {
    const user = sceneUserInput.value.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(user)) {
        const message = "Use 1-32 letters, numbers, spaces, _ or - for the user name.";
        sceneMessage.textContent = message;
        setSceneAccountMessage(message);
        return null;
    }
    localStorage.setItem("mujocoweb-scene-user", user);
    sceneAccountLabel.textContent = `User: ${user}`;
    return user;
}

async function sceneRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
    await refreshPublishedBackendUrl();
    const response = await fetch(backendHttpUrl(`/api/editor${path}`), {
        ...options,
        headers: options.body ? {"Content-Type": "application/json"} : {},
    });
    if (!response.ok) {
        let message = `Scene request failed (${response.status}).`;
        try {
            const error = await response.json() as {detail?: string};
            if (error.detail) message = error.detail;
        } catch { /* Keep the HTTP status message. */ }
        throw new Error(message);
    }
    return response.json() as Promise<T>;
}

async function loadUserList(announce = true): Promise<void> {
    if (announce) setSceneAccountMessage("Loading existing test users…");
    try {
        const result = await sceneRequest<{users: string[]}>("/users");
        const options = result.users.length
            ? result.users.map((user) => new Option(user, user))
            : [new Option("No users yet", "")];
        sceneUserSelect.replaceChildren(...options);
        const current = sceneUserInput.value.trim();
        const matchingUser = result.users.find((user) => user.toLocaleLowerCase() === current.toLocaleLowerCase());
        if (matchingUser) sceneUserSelect.value = matchingUser;
        sceneExistingUserButton.disabled = result.users.length === 0;
        if (announce) setSceneAccountMessage(result.users.length
            ? "Choose a user, or create a new name below."
            : "No users exist yet. Enter a name below to create the first one.");
    } catch (error) {
        sceneUserSelect.replaceChildren(new Option("Could not load users", ""));
        sceneExistingUserButton.disabled = true;
        if (announce) setSceneAccountMessage(error instanceof Error ? error.message : "Could not load users.");
    }
}

async function loadSceneList(announce = true): Promise<void> {
    const user = sceneUser();
    if (!user) return;
    sceneUserButton.disabled = true;
    if (announce) setSceneAccountMessage(`Opening ${user}'s test account…`);
    try {
        const result = await sceneRequest<{scenes: string[]}>(`/users/${encodeURIComponent(user)}/scenes`);
        const sceneOptions = result.scenes.map((name) => new Option(name, name));
        const divider = new Option("──────────", "", false, false);
        divider.disabled = true;
        sceneSelect.replaceChildren(...sceneOptions, divider, new Option("＋ New scene…", "__new_scene__"));
        const preferred = result.scenes.includes(sceneNameInput.value) ? sceneNameInput.value : result.scenes[0];
        if (preferred) sceneSelect.value = preferred;
        sceneDeleteButton.disabled = !preferred || preferred === "DAPG Relocate Start";
        await loadUserList(false);
        if (announce) setSceneAccountMessage(`${user}'s scenes are ready. No password is required in this test version.`);
    } catch (error) {
        sceneSelect.replaceChildren(new Option("Could not load scenes", ""));
        const message = error instanceof Error ? error.message : "Could not load scenes.";
        sceneMessage.textContent = message;
        setSceneAccountMessage(message);
    } finally {
        sceneUserButton.disabled = false;
    }
}

function startNewScene(): void {
    sceneAssets.splice(0, sceneAssets.length);
    selectedSceneAsset = -1;
    sceneNameInput.value = "Untitled scene";
    sceneSelect.value = "__new_scene__";
    sceneLoadButton.disabled = true;
    sceneDeleteButton.disabled = true;
    renderSceneDraft();
    renderSceneGizmo();
    reconnectSceneEditor();
    sceneMessage.textContent = "New empty scene ready. Add assets, choose a name, then press Save.";
}

function reconnectSceneEditor(): void {
    const previous = socket;
    socket = null;
    previous?.close();
    editorPreviewActive = false;
    window.setTimeout(() => connectToSimulation(false, true), 180);
}

function flashSceneButton(button: HTMLButtonElement, message: string, fallback: string): void {
    button.textContent = message;
    window.setTimeout(() => { button.textContent = fallback; }, 1600);
}

async function loadScene(): Promise<void> {
    const user = sceneUser();
    const name = sceneSelect.value;
    if (name === "__new_scene__") { startNewScene(); return; }
    if (!user || !name) { sceneMessage.textContent = "Choose a saved scene first."; return; }
    sceneLoadButton.disabled = true;
    sceneMessage.textContent = `Loading ${name}…`;
    try {
        const result = await sceneRequest<{name: string; assets: typeof sceneAssets}>(`/users/${encodeURIComponent(user)}/scenes/${encodeURIComponent(name)}`);
        sceneAssets.splice(0, sceneAssets.length, ...result.assets);
        selectedSceneAsset = -1;
        sceneNameInput.value = result.name;
        renderSceneDraft();
        renderSceneGizmo();
        reconnectSceneEditor();
        sceneMessage.textContent = `${result.name} loaded for ${user}.`;
        captureEvent("scene_loaded", {engine: selectedSimulationEngine, asset_count: sceneAssets.length});
        flashSceneButton(sceneLoadButton, "Loaded ✓", "Load");
    } catch (error) {
        sceneMessage.textContent = error instanceof Error ? error.message : "Could not load scene.";
        flashSceneButton(sceneLoadButton, "Failed", "Load");
    } finally {
        sceneLoadButton.disabled = false;
    }
}

async function deleteScene(): Promise<void> {
    const user = sceneUser();
    const name = sceneSelect.value;
    if (!user || !name || name === "__new_scene__") return;
    if (name === "DAPG Relocate Start") {
        sceneMessage.textContent = "The starter scene is kept as a safe fallback and cannot be deleted.";
        return;
    }
    if (!window.confirm(`Delete the saved scene “${name}” for ${user}? This cannot be undone.`)) return;
    sceneDeleteButton.disabled = true;
    sceneMessage.textContent = `Deleting ${name}…`;
    try {
        await sceneRequest(`/users/${encodeURIComponent(user)}/scenes/${encodeURIComponent(name)}`, {method: "DELETE"});
        if (sceneNameInput.value === name) sceneNameInput.value = "Untitled scene";
        await loadSceneList(false);
        sceneMessage.textContent = `${name} was deleted.`;
        captureEvent("scene_deleted", {engine: selectedSimulationEngine});
        flashSceneButton(sceneDeleteButton, "Deleted ✓", "Delete");
    } catch (error) {
        sceneMessage.textContent = error instanceof Error ? error.message : "Could not delete scene.";
        flashSceneButton(sceneDeleteButton, "Failed", "Delete");
    } finally {
        const selected = sceneSelect.value;
        sceneDeleteButton.disabled = !selected || selected === "DAPG Relocate Start" || selected === "__new_scene__";
    }
}

async function saveScene(): Promise<void> {
    const user = sceneUser();
    const name = sceneNameInput.value.trim();
    if (!user) return;
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,47}$/.test(name)) {
        sceneMessage.textContent = "Enter a valid scene name.";
        flashSceneButton(sceneSaveButton, "Invalid name", "Save");
        return;
    }
    sceneSaveButton.disabled = true;
    sceneMessage.textContent = "Saving scene on backend…";
    try {
        await sceneRequest(`/users/${encodeURIComponent(user)}/scenes/${encodeURIComponent(name)}`, {method: "PUT", body: JSON.stringify({name, assets: sceneAssets})});
        await loadSceneList(false);
        sceneSelect.value = name;
        sceneMessage.textContent = `${name} saved for ${user}.`;
        captureEvent("scene_saved", {engine: selectedSimulationEngine, asset_count: sceneAssets.length});
        flashSceneButton(sceneSaveButton, "Saved ✓", "Save");
    } catch (error) {
        sceneMessage.textContent = error instanceof Error ? error.message : "Could not save scene.";
        flashSceneButton(sceneSaveButton, "Failed", "Save");
    } finally {
        sceneSaveButton.disabled = false;
    }
}
renderSceneDraft();

const starterObject: GeneratedObject = {
    name: "Custom object",
    summary: "An editable object for the relocation task",
    parts: [{
        shape: "box",
        size: [0.03, 0.03, 0.03],
        position: [0, 0, 0],
        euler: [0, 0, 0],
        rgba: [0.9, 0.2, 0.2, 1],
        mass: 0.1,
    }],
};

function loadCurrentObjectCode(): void {
    objectCodeInput.value = JSON.stringify(generatedObject ?? starterObject, null, 2);
    localStorage.setItem("mujocoweb-object-code-draft", objectCodeInput.value);
    objectCodeMessage.textContent = "Current object loaded. Edit it, then validate and use it.";
}

function validateObjectCode(value: unknown): GeneratedObject {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
    const object = value as Record<string, unknown>;
    if (typeof object.name !== "string" || !object.name.trim() || object.name.length > 48) throw new Error("Name must be 1–48 characters.");
    if (typeof object.summary !== "string" || object.summary.length > 180) throw new Error("Summary must be at most 180 characters.");
    if (!Array.isArray(object.parts) || object.parts.length < 1 || object.parts.length > 6) throw new Error("Use 1–6 parts.");
    const shapes = new Set(["sphere", "box", "capsule", "cylinder", "ellipsoid"]);
    for (const [index, rawPart] of object.parts.entries()) {
        if (!rawPart || typeof rawPart !== "object" || Array.isArray(rawPart)) throw new Error(`Part ${index + 1} must be an object.`);
        const part = rawPart as Record<string, unknown>;
        if (!shapes.has(String(part.shape))) throw new Error(`Part ${index + 1}: unsupported shape.`);
        for (const [field, length, minimum, maximum] of [
            ["size", 3, 0.005, 0.09],
            ["position", 3, -0.12, 0.12],
            ["euler", 3, -3.142, 3.142],
            ["rgba", 4, 0, 1],
        ] as const) {
            const values = part[field];
            if (!Array.isArray(values) || values.length !== length || values.some((v) => typeof v !== "number" || !Number.isFinite(v) || v < minimum || v > maximum)) {
                throw new Error(`Part ${index + 1}: ${field} must have ${length} numbers between ${minimum} and ${maximum}.`);
            }
        }
        if (typeof part.mass !== "number" || !Number.isFinite(part.mass) || part.mass < 0.005 || part.mass > 1.5) {
            throw new Error(`Part ${index + 1}: mass must be between 0.005 and 1.5 kg.`);
        }
    }
    return {name: object.name, summary: object.summary, parts: object.parts as ObjectPart[], generator: "manual-json"};
}

function applyObjectCode(): void {
    try {
        const parsed = JSON.parse(objectCodeInput.value) as unknown;
        if (objectCodeInput.value.length > 7500) throw new Error("Object code is too large (7,500-character limit).");
        generatedObject = validateObjectCode(parsed);
        populateTask("relocate");
        showGeneratedObject();
        objectCodeMessage.textContent = "Valid object. Apply the configuration, then start the simulation.";
    } catch (error) {
        objectCodeMessage.textContent = error instanceof Error ? error.message : "Invalid object code.";
    }
}

objectCodeInput.value = localStorage.getItem("mujocoweb-object-code-draft") ?? JSON.stringify(starterObject, null, 2);
objectCodeInput.addEventListener("input", () => localStorage.setItem("mujocoweb-object-code-draft", objectCodeInput.value));
loadObjectCodeButton.addEventListener("click", loadCurrentObjectCode);
applyObjectCodeButton.addEventListener("click", applyObjectCode);

type EditorTreeNode = {kind: "directory"; name: string; children: EditorTreeNode[]} | {kind: "file"; name: string; id: string};
type TaskFile = {id: string; name: string; path: string; usedBy?: string[]};
type TaskFiles = {engine: string; task: string; taskName: string; own: TaskFile[]; shared: TaskFile[]; engineFiles: TaskFile[]};
// Files of the task loaded in the live simulation, to warn before saving a file other tasks use too.
let editorTaskFiles: TaskFiles | null = null;
let editorTaskKey = "";
type EditorDocument = {id: string; name: string; description: string; content: string; sha256: string; revisions: string[]};
type EditorLocation = {fileId: string; position: number};
let editorFileId = "";
let editorView: EditorView | null = null;
type AssistantMessage = {role: "user" | "assistant"; content: string; model?: string};
type AssistantQuota = {day_remaining: number; month_remaining?: number};
function assistantQuotaText(quota: AssistantQuota): string {
    return quota.month_remaining === undefined
        ? `${quota.day_remaining} public requests left today`
        : `${quota.day_remaining} public requests left today · ${quota.month_remaining} this month`;
}
type AssistantModelInfo = {id: string; label: string; hint: string; provider: string; available: boolean};
const ASSISTANT_STORAGE_KEY = "mujocoweb-ai-assistant-history";
const ASSISTANT_MODEL_STORAGE_KEY = "mujocoweb-ai-assistant-model";
const assistantModelLabels = new Map<string, string>(
    Array.from(aiAssistantModel.options, (option) => [option.value, option.textContent || option.value] as [string, string]),
);
let assistantMessages: AssistantMessage[] = [];
let assistantRequestPending = false;
let pendingSceneProposal: SceneProposal | null = null;

try {
    const storedMessages = JSON.parse(localStorage.getItem(ASSISTANT_STORAGE_KEY) || "[]") as unknown;
    if (Array.isArray(storedMessages)) {
        assistantMessages = storedMessages.filter((message): message is AssistantMessage => {
            if (!message || typeof message !== "object") return false;
            const candidate = message as Record<string, unknown>;
            return (candidate.role === "user" || candidate.role === "assistant") && typeof candidate.content === "string";
        }).slice(-30);
    }
} catch {
    localStorage.removeItem(ASSISTANT_STORAGE_KEY);
}

const storedAssistantModel = localStorage.getItem(ASSISTANT_MODEL_STORAGE_KEY);
if (storedAssistantModel && assistantModelLabels.has(storedAssistantModel)) aiAssistantModel.value = storedAssistantModel;
let assistantModelsLoaded = false;

/** Ask the backend which models it offers and whether Claude is configured there. */
async function loadAssistantModels(): Promise<void> {
    if (assistantModelsLoaded) return;
    try {
        // The assistant runs as Vercel functions on this site, independent of the GPU backend.
        const response = await fetch("/api/assistant/models");
        if (!response.ok) return;
        const result = await response.json() as {default: string; models: AssistantModelInfo[]};
        if (!Array.isArray(result.models) || !result.models.length) return;
        const keep = localStorage.getItem(ASSISTANT_MODEL_STORAGE_KEY);
        aiAssistantModel.replaceChildren(...result.models.map((model) => {
            assistantModelLabels.set(model.id, model.label);
            const option = document.createElement("option");
            option.value = model.id;
            option.textContent = model.available ? model.label : `${model.label} (unavailable)`;
            option.title = model.hint;
            return option;
        }));
        const ids = result.models.map((model) => model.id);
        aiAssistantModel.value = keep && ids.includes(keep) ? keep : ids.includes(result.default) ? result.default : ids[0];
        assistantModelsLoaded = true;
    } catch { /* Keep the built-in list; the backend checks the choice anyway. */ }
}

function assistantFileLabel(): string {
    if (!editorFileId) return "no source file selected";
    return editorFileId.replace(":", "/");
}

function updateAssistantContext(): void {
    const engine = selectedSimulationEngine === "isaaclab" ? "Isaac Lab" : "MuJoCo / DAPG";
    aiAssistantContext.textContent = `${engine} · ${assistantFileLabel()}`;
}

function renderAssistantMessages(): void {
    aiAssistantMessages.replaceChildren();
    const messages = assistantMessages.length ? assistantMessages : [{
        role: "assistant" as const,
        content: "Hi — ask me about the simulation, an error, or the source file currently open in the editor.",
    }];
    for (const message of messages) {
        const article = document.createElement("article");
        article.className = `ai-message ${message.role}`;
        const label = document.createElement("strong");
        label.textContent = message.role === "user"
            ? "You"
            : message.model ? `AI · ${assistantModelLabels.get(message.model) ?? message.model}` : "AI";
        const body = document.createElement("pre");
        body.textContent = message.content;
        article.append(label, body);
        aiAssistantMessages.append(article);
    }
    if (pendingSceneProposal) {
        const proposal = document.createElement("section");
        proposal.className = "ai-scene-proposal";
        const title = document.createElement("strong");
        title.textContent = pendingSceneProposal.name;
        const summary = document.createElement("p");
        summary.textContent = pendingSceneProposal.summary;
        const assetList = document.createElement("p");
        assetList.className = "ai-scene-assets";
        assetList.textContent = pendingSceneProposal.assets.map((asset) => asset.asset === "kuka_allegro" ? "KUKA LBR iiwa + Allegro" : asset.asset).join(" · ");
        proposal.append(title, summary, assetList);
        for (const warning of pendingSceneProposal.warnings) {
            const warningLine = document.createElement("p");
            warningLine.className = "ai-scene-warning";
            warningLine.textContent = `Note: ${warning}`;
            proposal.append(warningLine);
        }
        const actions = document.createElement("div");
        const applyButton = document.createElement("button");
        applyButton.type = "button";
        applyButton.textContent = "Apply scene";
        applyButton.addEventListener("click", () => void applyAssistantScene(false));
        const saveButton = document.createElement("button");
        saveButton.type = "button";
        saveButton.textContent = "Apply & save";
        saveButton.addEventListener("click", () => void applyAssistantScene(true));
        actions.append(applyButton, saveButton);
        proposal.append(actions);
        aiAssistantMessages.append(proposal);
    }
    aiAssistantMessages.scrollTop = aiAssistantMessages.scrollHeight;
}

function persistAssistantMessages(): void {
    assistantMessages = assistantMessages.slice(-30);
    localStorage.setItem(ASSISTANT_STORAGE_KEY, JSON.stringify(assistantMessages));
    renderAssistantMessages();
}

function setAssistantOpen(open: boolean): void {
    aiAssistantPanel.hidden = !open;
    aiAssistantLauncher.setAttribute("aria-expanded", String(open));
    if (open) {
        updateAssistantContext();
        renderAssistantMessages();
        void loadAssistantModels();
        if (aiAssistantPanel.classList.contains("builder-mode")) {
            aiAssistantPanel.classList.add("maximized");
            aiAssistantMaximizeButton.textContent = "↘";
            aiAssistantMaximizeButton.title = "Restore assistant";
            environmentBuilder.show();
        }
        window.setTimeout(() => aiAssistantInput.focus(), 0);
    } else {
        aiAssistantPanel.classList.remove("maximized");
        aiAssistantMaximizeButton.textContent = "↗";
        aiAssistantMaximizeButton.title = "Maximize assistant";
    }
}

async function sendAssistantMessage(): Promise<void> {
    const prompt = aiAssistantInput.value.trim();
    if (!prompt || assistantRequestPending) return;
    const history = assistantMessages.slice(-10);
    assistantMessages.push({role: "user", content: prompt});
    persistAssistantMessages();
    aiAssistantInput.value = "";
    assistantRequestPending = true;
    aiAssistantSendButton.disabled = true;
    aiAssistantSceneButton.disabled = true;
    aiAssistantSendButton.textContent = "Thinking…";
    const thinking = document.createElement("article");
    thinking.className = "ai-message assistant thinking";
    thinking.textContent = "AI is thinking…";
    aiAssistantMessages.append(thinking);
    aiAssistantMessages.scrollTop = aiAssistantMessages.scrollHeight;
    try {
        const response = await fetch("/api/assistant/chat", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({
                prompt,
                engine: selectedSimulationEngine,
                file_id: aiAssistantIncludeFile.checked ? editorFileId || null : null,
                file_content: aiAssistantIncludeFile.checked ? editorView?.state.doc.toString().slice(0, 20_000) || null : null,
                history: history.map(({role, content}) => ({role, content})),
                model: aiAssistantModel.value,
            }),
        });
        if (!response.ok) {
            let message = `Assistant request failed (${response.status}).`;
            try {
                const error = await response.json() as {detail?: string};
                if (error.detail) message = error.detail;
            } catch { /* Keep the status message. */ }
            throw new Error(message);
        }
        const result = await response.json() as {reply: string; model?: string; note?: string | null; quota?: AssistantQuota};
        assistantMessages.push({role: "assistant", content: result.note ? `${result.note}\n\n${result.reply}` : result.reply, model: result.model});
        if (result.quota) {
            aiAssistantQuota.textContent = assistantQuotaText(result.quota);
        }
    } catch (error) {
        assistantMessages.push({
            role: "assistant",
            content: error instanceof Error ? `I could not answer: ${error.message}` : "I could not reach the assistant service.",
        });
    } finally {
        assistantRequestPending = false;
        aiAssistantSendButton.disabled = false;
        aiAssistantSceneButton.disabled = false;
        aiAssistantSendButton.textContent = "Send";
        persistAssistantMessages();
        aiAssistantInput.focus();
    }
}

async function applyAssistantScene(saveAfter: boolean): Promise<void> {
    const proposal = pendingSceneProposal;
    if (!proposal) return;
    sceneAssets.splice(0, sceneAssets.length, ...proposal.assets.map((asset) => ({
        ...asset,
        position: [...asset.position],
        rotation: [...asset.rotation],
        scale: [...asset.scale],
        color: [...asset.color],
    })));
    sceneNameInput.value = proposal.name;
    selectedSceneAsset = -1;
    pendingSceneProposal = null;
    renderSceneDraft();
    renderSceneGizmo();
    reconnectSceneEditor();
    assistantMessages.push({
        role: "assistant",
        content: `${proposal.name} is now active in the scene editor.${saveAfter ? " Saving it to the current user…" : " Use Save whenever you want to keep it."}`,
    });
    persistAssistantMessages();
    if (saveAfter) await saveScene();
}

async function buildAssistantScene(): Promise<void> {
    const prompt = aiAssistantInput.value.trim();
    if (prompt.length < 3 || assistantRequestPending) return;
    assistantMessages.push({role: "user", content: prompt});
    pendingSceneProposal = null;
    persistAssistantMessages();
    aiAssistantInput.value = "";
    assistantRequestPending = true;
    aiAssistantSendButton.disabled = true;
    aiAssistantSceneButton.disabled = true;
    aiAssistantSceneButton.textContent = "Building…";
    const thinking = document.createElement("article");
    thinking.className = "ai-message assistant thinking";
    thinking.textContent = "AI is arranging the scene…";
    aiAssistantMessages.append(thinking);
    aiAssistantMessages.scrollTop = aiAssistantMessages.scrollHeight;
    try {
        const response = await fetch("/api/assistant/scene", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({prompt, engine: selectedSimulationEngine, current_assets: sceneAssets, model: aiAssistantModel.value}),
        });
        if (!response.ok) {
            let message = `Scene builder request failed (${response.status}).`;
            try {
                const error = await response.json() as {detail?: string};
                if (error.detail) message = error.detail;
            } catch { /* Keep the status message. */ }
            throw new Error(message);
        }
        const result = await response.json() as {scene: SceneProposal; model?: string; note?: string | null; quota?: AssistantQuota};
        pendingSceneProposal = result.scene;
        assistantMessages.push({
            role: "assistant",
            content: `${result.note ? `${result.note}\n\n` : ""}Scene proposal ready: ${result.scene.summary}`,
            model: result.model,
        });
        if (result.quota) {
            aiAssistantQuota.textContent = assistantQuotaText(result.quota);
        }
    } catch (error) {
        assistantMessages.push({
            role: "assistant",
            content: error instanceof Error ? `I could not build the scene: ${error.message}` : "I could not reach the scene builder.",
        });
    } finally {
        assistantRequestPending = false;
        aiAssistantSendButton.disabled = false;
        aiAssistantSceneButton.disabled = false;
        aiAssistantSceneButton.textContent = "Build scene";
        persistAssistantMessages();
        aiAssistantInput.focus();
    }
}

renderAssistantMessages();
updateAssistantContext();
let renderedEditorEngine: SimulationEngine | null = null;
const editorBackHistory: EditorLocation[] = [];
const editorForwardHistory: EditorLocation[] = [];

function currentEditorLocation(): EditorLocation | null {
    return editorFileId && editorView ? {fileId: editorFileId, position: editorView.state.selection.main.head} : null;
}

function updateEditorHistoryButtons(): void {
    editorBackButton.disabled = editorBackHistory.length === 0;
    editorForwardButton.disabled = editorForwardHistory.length === 0;
}

function createCodeEditor(content: string, position = 0): void {
    editorView?.destroy();
    editorContent.replaceChildren();
    editorView = new EditorView({
        state: EditorState.create({
            doc: content,
            selection: {anchor: Math.min(position, content.length)},
            extensions: [
                history(),
                keymap.of([...defaultKeymap, ...historyKeymap]),
                python(),
                syntaxHighlighting(defaultHighlightStyle),
                EditorView.lineWrapping,
                EditorView.editable.of(Boolean(editorToken)),
                EditorView.domEventHandlers({
                    mousedown: (event, view) => {
                        if (!(event.ctrlKey || event.metaKey)) return false;
                        const positionAtPointer = view.posAtCoords({x: event.clientX, y: event.clientY});
                        const word = positionAtPointer === null ? null : view.state.wordAt(positionAtPointer);
                        if (!word) return false;
                        event.preventDefault();
                        void goToDefinition(view.state.sliceDoc(word.from, word.to));
                        return true;
                    },
                }),
            ],
        }),
        parent: editorContent,
    });
    editorView.focus();
}

async function editorRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
    await refreshPublishedBackendUrl();
    const editorUrl = new URL(backendHttpUrl(`/api/editor${path}`));
    editorUrl.searchParams.set("engine", selectedSimulationEngine);
    const headers: Record<string, string> = options.body ? {"Content-Type": "application/json"} : {};
    if (editorToken) headers.Authorization = `Bearer ${editorToken}`;
    const response = await fetch(editorUrl, {
        ...options,
        headers,
    });
    if (!response.ok) {
        let message = `Editor request failed (${response.status}).`;
        try {
            const error = await response.json() as {detail?: string};
            if (error.detail) message = error.detail;
        } catch { /* Keep the HTTP status message. */ }
        throw new Error(message);
    }
    return response.json() as Promise<T>;
}

function editorStatus(message: string): void {
    editorMessage.textContent = message;
}

function updateEditorEngineUi(): void {
    const usesIsaac = selectedSimulationEngine === "isaaclab";
    updateAssistantContext();
    codeEditorTitle.textContent = usesIsaac ? "Isaac Lab source editor" : "MuJoCo / DAPG source editor";
    editorLogsTitle.textContent = usesIsaac ? "Isaac Lab log" : "MuJoCo backend log";
    codeEditorSubtitle.textContent = usesIsaac
        ? "Browse the active Franka task, robot, policy configs and persistent RTX web worker. Saved runtime changes restart Isaac Lab."
        : "Browse the DAPG and RoboHive sources used by the MuJoCo simulation. Saved runtime changes restart the backend.";
    editorSaveButton.textContent = usesIsaac ? "Save and apply to Isaac Lab" : "Save and restart backend";
    if (renderedEditorEngine === selectedSimulationEngine) return;
    renderedEditorEngine = selectedSimulationEngine;
    editorFileId = "";
    editorRevision = "";
    editorBackHistory.length = 0;
    editorForwardHistory.length = 0;
    updateEditorHistoryButtons();
    editorView?.destroy();
    editorView = null;
    editorContent.replaceChildren();
    editorCurrentFile.textContent = "Choose a source file";
    editorDescription.textContent = "";
    editorSaveButton.disabled = true;
    editorRevisionSelect.disabled = true;
    editorRestoreButton.disabled = true;
    void loadEditorTree();
    void refreshEditorLogs();
}

async function connectEditor(): Promise<void> {
    editorToken = editorPassword.value.trim();
    if (!editorToken) {
        editorStatus("Enter the private editor password first.");
        return;
    }
    editorConnectButton.disabled = true;
    editorStatus("Enabling owner editing…");
    try {
        await editorRequest<{authenticated: boolean}>("/auth");
        editorConnectButton.textContent = "Owner editing enabled";
        editorPassword.disabled = true;
        editorStatus("Owner editing enabled. Saved changes will run on the backend computer.");
        if (editorFileId) await loadEditorFile(currentEditorLocation()?.position ?? 0);
    } catch (error) {
        editorToken = "";
        editorStatus(error instanceof Error ? error.message : "Could not enable owner editing.");
    } finally {
        if (!editorToken) editorConnectButton.disabled = false;
    }
}

function renderEditorTree(nodes: EditorTreeNode[]): DocumentFragment {
    const fragment = document.createDocumentFragment();
    for (const node of nodes) {
        if (node.kind === "directory") {
            const details = document.createElement("details");
            details.className = "editor-tree-directory";
            details.open = node.name === "dapg" || node.name === "live-robohive" || node.name.startsWith("isaac-");
            const summary = document.createElement("summary");
            summary.textContent = node.name;
            details.append(summary, renderEditorTree(node.children));
            fragment.append(details);
        } else {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "editor-tree-file";
            button.textContent = node.name;
            button.dataset.fileId = node.id;
            button.addEventListener("click", () => openEditorTreeFile(node.id));
            fragment.append(button);
        }
    }
    return fragment;
}

function openEditorTreeFile(fileId: string): void {
    const previousLocation = currentEditorLocation();
    if (previousLocation && previousLocation.fileId !== fileId) {
        editorBackHistory.push(previousLocation);
        editorForwardHistory.length = 0;
        updateEditorHistoryButtons();
    }
    editorFileId = fileId;
    void loadEditorFile();
}

function currentTaskKey(): string {
    return `${selectedSimulationEngine}:${selectedSimulationEngine === "isaaclab" ? selectedIsaacTask : selectedTaskId}`;
}

function renderTaskFiles(files: TaskFiles): HTMLElement {
    const box = document.createElement("section");
    box.className = "editor-task-scope";
    const head = document.createElement("div");
    head.className = "editor-task-scope-head";
    head.innerHTML = `<span>Loaded task</span><strong></strong>`;
    head.querySelector("strong")!.textContent = files.taskName;
    box.append(head);
    const group = (title: string, hint: string, kind: string, items: TaskFile[]) => {
        if (!items.length) return;
        const wrap = document.createElement("div");
        wrap.className = `editor-task-group ${kind}`;
        const label = document.createElement("div");
        label.className = "editor-task-group-label";
        label.textContent = title;
        label.dataset.tip = hint;
        wrap.append(label);
        for (const item of items) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "editor-tree-file";
            button.dataset.fileId = item.id;
            button.textContent = item.name;
            if (item.usedBy?.length) {
                const badge = document.createElement("em");
                badge.textContent = `+${item.usedBy.length}`;
                button.append(badge);
                button.dataset.tip = `${item.path}\nAlso used by: ${item.usedBy.join(", ")}`;
            } else {
                button.dataset.tip = item.path;
            }
            button.addEventListener("click", () => openEditorTreeFile(item.id));
            wrap.append(button);
        }
        box.append(wrap);
    };
    group("Only this task", "Changes here affect only this task.", "own", files.own);
    group("Shared with other tasks", "Changes here also change the tasks listed on each file.", "shared", files.shared);
    group(files.engine === "isaaclab" ? "Engine · all Isaac tasks" : "Engine · all MuJoCo tasks", "These files start and run every task of this engine.", "engine", files.engineFiles);
    if (!files.own.length) {
        const note = document.createElement("p");
        note.className = "editor-task-note";
        note.textContent = "This task has no files of its own yet; every file is shared.";
        box.insertBefore(note, box.children[1] ?? null);
    }
    return box;
}

async function loadEditorTree(): Promise<void> {
    editorTreeReloadButton.disabled = true;
    editorTree.textContent = "Loading repository…";
    try {
        editorTaskKey = currentTaskKey();
        const task = editorTaskKey.split(":")[1];
        const [result, files] = await Promise.all([
            editorRequest<{roots: EditorTreeNode[]}>("/tree"),
            editorRequest<TaskFiles>(`/task-files?task=${encodeURIComponent(task)}`).catch(() => null),
        ]);
        editorTaskFiles = files;
        const all = document.createElement("details");
        all.className = "editor-tree-all";
        all.open = !files;
        const summary = document.createElement("summary");
        summary.textContent = "All files";
        all.append(summary, renderEditorTree(result.roots));
        editorTree.replaceChildren(...(files ? [renderTaskFiles(files)] : []), all);
        document.querySelectorAll(".editor-tree-file").forEach((button) => {
            button.classList.toggle("selected", (button as HTMLElement).dataset.fileId === editorFileId);
        });
        editorTreeReloadButton.disabled = false;
    } catch (error) {
        editorTree.textContent = error instanceof Error ? error.message : "Could not load repository.";
    }
}

async function loadEditorFile(position = 0): Promise<void> {
    const fileId = editorFileId;
    if (!fileId) return;
    editorStatus("Loading source file…");
    try {
        const file = await editorRequest<EditorDocument>(`/files/${encodeURIComponent(fileId)}`);
        createCodeEditor(file.content, position);
        editorRevision = file.sha256;
        editorCurrentFile.textContent = file.description;
        editorDescription.textContent = `${file.name} · ${file.description}`;
        updateAssistantContext();
        document.querySelectorAll(".editor-tree-file").forEach((button) => {
            button.classList.toggle("selected", (button as HTMLElement).dataset.fileId === fileId);
        });
        editorRevisionSelect.replaceChildren(...file.revisions.map((revision) => {
            const option = document.createElement("option");
            option.value = revision;
            option.textContent = revision === "original" ? "Original before browser edits" : revision;
            return option;
        }));
        editorSaveButton.disabled = !editorToken;
        editorRevisionSelect.disabled = !editorToken || file.revisions.length === 0;
        editorRestoreButton.disabled = !editorToken || file.revisions.length === 0;
        editorStatus(editorToken
            ? "Owner editing enabled. Saving creates a backup and applies the change to the relevant runtime."
            : "Public read-only view. No password is needed to browse the source.");
    } catch (error) {
        editorStatus(error instanceof Error ? error.message : "Could not load source file.");
    }
}

async function goToDefinition(symbol: string): Promise<void> {
    if (!editorFileId || !/^[A-Za-z_]\w*$/.test(symbol)) return;
    editorStatus(`Finding definition of ${symbol}…`);
    try {
        const result = await editorRequest<{id: string; line: number}>(`/definitions?file_id=${encodeURIComponent(editorFileId)}&symbol=${encodeURIComponent(symbol)}`);
        const previousLocation = currentEditorLocation();
        if (previousLocation) editorBackHistory.push(previousLocation);
        editorForwardHistory.length = 0;
        editorFileId = result.id;
        await loadEditorFile();
        if (editorView) {
            const target = editorView.state.doc.line(Math.min(result.line, editorView.state.doc.lines)).from;
            editorView.dispatch({selection: {anchor: target}, scrollIntoView: true});
        }
        updateEditorHistoryButtons();
    } catch (error) {
        editorStatus(error instanceof Error ? error.message : `No definition found for ${symbol}.`);
    }
}

async function moveEditorHistory(source: EditorLocation[], destination: EditorLocation[]): Promise<void> {
    const target = source.pop();
    const current = currentEditorLocation();
    if (!target) return;
    if (current) destination.push(current);
    editorFileId = target.fileId;
    await loadEditorFile(target.position);
    updateEditorHistoryButtons();
}

async function saveEditorFile(): Promise<void> {
    if (!editorRevision || !editorToken) return;
    const sharedFile = editorTaskFiles?.shared.find((file) => file.id === editorFileId);
    const engineFile = editorTaskFiles?.engineFiles.find((file) => file.id === editorFileId);
    const reach = sharedFile
        ? `\n\nCareful: this file is shared. Saving also changes: ${sharedFile.usedBy?.join(", ")}.`
        : engineFile ? "\n\nCareful: this is an engine file. Saving changes every task of this engine." : "";
    if (!window.confirm(`Save this source file and apply it to ${selectedSimulationEngine === "isaaclab" ? "Isaac Lab" : "the MuJoCo backend"}? The code will run with this computer's user permissions.${reach}`)) return;
    editorSaveButton.disabled = true;
    editorStatus("Validating and saving…");
    try {
        const result = await editorRequest<{sha256: string; restarting: boolean; runtime?: string}>(`/files/${encodeURIComponent(editorFileId)}`, {
            method: "PUT",
            body: JSON.stringify({content: editorView?.state.doc.toString() ?? "", expected_sha256: editorRevision}),
        });
        editorStatus(result.restarting
            ? `Saved. ${result.runtime === "isaaclab" ? "Isaac Lab" : "The backend"} is restarting; the warm-up can take a short while.`
            : "Saved. No running service restart was required.");
        editorView?.destroy();
        editorView = null;
    } catch (error) {
        editorStatus(error instanceof Error ? error.message : "Could not save source file.");
    } finally {
        editorSaveButton.disabled = false;
    }
}

async function restoreEditorFile(): Promise<void> {
    const revision = editorRevisionSelect.value;
    if (!revision || !editorRevision || !editorToken) return;
    if (!window.confirm(`Restore ${revision === "original" ? "the original file" : revision} and apply it to the relevant runtime?`)) return;
    editorRestoreButton.disabled = true;
    editorStatus("Restoring backup…");
    try {
        await editorRequest(`/files/restore/${encodeURIComponent(editorFileId)}`, {
            method: "POST",
            body: JSON.stringify({revision, expected_sha256: editorRevision}),
        });
        editorStatus("Backup restored. The relevant runtime is applying the change.");
        editorView?.destroy();
        editorView = null;
    } catch (error) {
        editorStatus(error instanceof Error ? error.message : "Could not restore backup.");
    } finally {
        editorRestoreButton.disabled = false;
    }
}

function hasLogTextSelection(): boolean {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
    return selection.getRangeAt(0).intersectsNode(editorLogsOutput);
}

async function refreshEditorLogs(preserveSelection = false): Promise<void> {
    if (editorLogsLoading) return;
    if (preserveSelection && hasLogTextSelection()) {
        editorLogsMessage.textContent = "Auto-refresh paused while text is selected.";
        return;
    }
    editorLogsLoading = true;
    editorLogsRefreshButton.disabled = true;
    try {
        const atBottom = editorLogsOutput.scrollTop + editorLogsOutput.clientHeight >= editorLogsOutput.scrollHeight - 30;
        const result = await editorRequest<{logs: string}>("/logs");
        if (preserveSelection && hasLogTextSelection()) {
            editorLogsMessage.textContent = "Auto-refresh paused while text is selected.";
            return;
        }
        editorLogsOutput.textContent = result.logs || "No backend logs yet.";
        if (atBottom) editorLogsOutput.scrollTop = editorLogsOutput.scrollHeight;
        editorLogsMessage.textContent = "";
    } catch (error) {
        editorLogsMessage.textContent = error instanceof Error ? error.message : "Could not load backend logs.";
    } finally {
        editorLogsLoading = false;
        editorLogsRefreshButton.disabled = false;
    }
}

function setEditorOpen(open: boolean): void {
    if (open) setLogsOpen(false);
    workbench.classList.toggle("editor-open", open);
    codeEditorButton.setAttribute("aria-expanded", String(open));
    codeEditorDialog.inert = !open;
    codeEditorDialog.setAttribute("aria-hidden", String(!open));
    if (open) {
        editorTree.focus();
    } else {
        codeEditorButton.focus();
    }
}

function setLogsOpen(open: boolean): void {
    if (open) setEditorOpen(false);
    workbench.classList.toggle("logs-open", open);
    editorLogsExpandButton.textContent = open ? "← Simulation" : "Expand";
    editorLogsExpandButton.setAttribute("aria-expanded", String(open));
    if (open) {
        editorLogsOutput.focus();
    }
}

codeEditorDialog.inert = true;
codeEditorDialog.setAttribute("aria-hidden", "true");
codeEditorButton.addEventListener("click", () => { setSceneAccountOpen(false); setEditorOpen(true); });
codeEditorRailButton.addEventListener("click", () => { setSceneAccountOpen(false); setEditorOpen(true); });
closeCodeEditorButton.addEventListener("click", () => setEditorOpen(false));
simulationPane.addEventListener("click", (event) => {
    if (!workbench.classList.contains("editor-open") && !workbench.classList.contains("logs-open")) return;
    event.preventDefault();
    event.stopPropagation();
    if (workbench.classList.contains("editor-open")) setEditorOpen(false);
    else setLogsOpen(false);
}, true);
editorConnectButton.addEventListener("click", connectEditor);
editorPassword.addEventListener("keydown", (event) => {
    if (event.key === "Enter") void connectEditor();
});
editorLoadButton.addEventListener("click", () => void loadEditorFile());
editorTreeReloadButton.addEventListener("click", () => void loadEditorTree());
editorSaveButton.addEventListener("click", saveEditorFile);
editorRestoreButton.addEventListener("click", restoreEditorFile);
editorLogsRefreshButton.addEventListener("click", () => void refreshEditorLogs());
editorLogsExpandButton.addEventListener("click", () => setLogsOpen(!workbench.classList.contains("logs-open")));
editorLogsPanel.addEventListener("click", (event) => {
    if (workbench.classList.contains("logs-open")) return;
    const target = event.target as HTMLElement;
    if (target.closest("button, input, textarea, select, a, label, [contenteditable='true'], .editor-logs-output")) return;
    setLogsOpen(true);
});
editorBackButton.addEventListener("click", () => void moveEditorHistory(editorBackHistory, editorForwardHistory));
editorForwardButton.addEventListener("click", () => void moveEditorHistory(editorForwardHistory, editorBackHistory));
aiAssistantLauncher.addEventListener("click", () => setAssistantOpen(Boolean(aiAssistantPanel.hidden)));
aiAssistantMinimizeButton.addEventListener("click", () => setAssistantOpen(false));
aiAssistantMaximizeButton.addEventListener("click", () => {
    const maximized = aiAssistantPanel.classList.toggle("maximized");
    aiAssistantMaximizeButton.textContent = maximized ? "↘" : "↗";
    aiAssistantMaximizeButton.title = maximized ? "Restore assistant" : "Maximize assistant";
    aiAssistantInput.focus();
});
aiAssistantClearButton.addEventListener("click", () => {
    assistantMessages = [];
    pendingSceneProposal = null;
    localStorage.removeItem(ASSISTANT_STORAGE_KEY);
    renderAssistantMessages();
    aiAssistantInput.focus();
});
aiAssistantSceneButton.addEventListener("click", () => void buildAssistantScene());
const trainingProgress = initTrainingProgress({
    request: trainingRequest,
    cloudJob: cloudJobDetail,
    currentTask: () => selectedIsaacTask,
    taskName: (task) => isIsaacTask(task) ? isaacTaskName(task) : task,
    playingCheckpoint: () => activePolicyCheckpoint,
    play: playTrainingCheckpoint,
    isVisible: () => !document.querySelector("#cloudPanel")?.classList.contains("collapsed"),
});
initCloud(document.querySelector<HTMLButtonElement>("#cloudButton")!, trainingProgress);
trainingProgress.setTask(selectedSimulationEngine, selectedSimulationEngine === "isaaclab" ? selectedIsaacTask : selectedTaskId);

/** Load a training checkpoint into the live simulation (switching task first if needed). */
async function playTrainingCheckpoint(task: string, checkpointId: string): Promise<void> {
    if (!isIsaacTask(task)) throw new Error("This run's task cannot be played in the simulation.");
    const connected = socket !== null && socket.readyState === WebSocket.OPEN;
    if (selectedSimulationEngine !== "isaaclab" || selectedIsaacTask !== task || !connected) {
        await loadBoardTile({engine: "isaaclab", task});
    }
    await refreshCheckpoints();
    if (![...checkpointSelect.options].some((option) => option.value === checkpointId)) {
        checkpointSelect.append(new Option(checkpointId, checkpointId));
    }
    checkpointSelect.value = checkpointId;
    await loadPolicyCheckpoint();
}
initTooltips();
const taskBoard = initTaskBoard({
    root: document.querySelector<HTMLElement>("#taskBoard")!,
    getActive: () => ({engine: selectedSimulationEngine, task: selectedSimulationEngine === "isaaclab" ? selectedIsaacTask : selectedTaskId}),
    isActiveSame: (tile) => tile.engine === selectedSimulationEngine
        && tile.task === (tile.engine === "isaaclab" ? selectedIsaacTask : selectedTaskId)
        && socket !== null && socket.readyState === WebSocket.OPEN,
    load: loadBoardTile,
    captureFrame: () => frameToThumbnail(simulationImage),
});
// Every task that has no thumbnail yet gets one automatically: when the owner's
// browser has shown it live for a few seconds, the current frame is saved.
let thumbnailCandidate: {key: string; since: number} | null = null;
window.setInterval(() => {
    const tile: TileRef = {engine: selectedSimulationEngine, task: selectedSimulationEngine === "isaaclab" ? selectedIsaacTask : selectedTaskId};
    const live = socket !== null && socket.readyState === WebSocket.OPEN && simulationImage.classList.contains("visible");
    if (!live || !taskBoard.needsThumbnail(tile)) { thumbnailCandidate = null; return; }
    const key = `${tile.engine}:${tile.task}`;
    if (thumbnailCandidate?.key !== key) { thumbnailCandidate = {key, since: Date.now()}; return; }
    if (Date.now() - thumbnailCandidate.since < 4000) return;
    thumbnailCandidate = null;
    void frameToThumbnail(simulationImage).then((jpeg) => jpeg && taskBoard.saveThumbnail(tile, jpeg));
}, 1500);
document.querySelector<HTMLButtonElement>("#taskBoardButton")!.addEventListener("click", () => {
    document.querySelector<HTMLElement>("#taskBoard")!.scrollIntoView({behavior: "smooth", block: "start"});
});

// The page opens at the live simulation; the overview above it is one scroll up.
// The overview still grows while its tiles load, so the position is held until
// the visitor does something (after that the browser keeps the place itself).
(function openAtSimulation(): void {
    window.history.scrollRestoration = "manual";
    const hold = (): void => {
        let top = -16;
        // offsetTop ignores the page's fade-in shift, unlike getBoundingClientRect.
        for (let node: HTMLElement | null = workbench; node; node = node.offsetParent as HTMLElement | null) top += node.offsetTop;
        window.scrollTo({top, behavior: "instant"});
    };
    const observer = new ResizeObserver(hold);
    const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const release = (): void => {
        observer.disconnect();
        for (const name of inputs) window.removeEventListener(name, release, true);
    };
    for (const name of inputs) window.addEventListener(name, release, {capture: true, passive: true});
    window.setTimeout(release, 15000);
    hold();
    observer.observe(document.querySelector<HTMLElement>("#taskBoard")!);
    observer.observe(document.querySelector<HTMLElement>(".hero")!);
})();

async function waitForFirstFrame(timeoutMs: number): Promise<void> {
    simulationImage.classList.remove("visible");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (simulationImage.classList.contains("visible")) return;
        await new Promise((resolve) => window.setTimeout(resolve, 400));
    }
}

async function loadBoardTile(tile: TileRef): Promise<void> {
    captureEvent("task_board_load", {engine: tile.engine, task: tile.task});
    if (tile.engine === "mujoco") {
        selectedSimulationEngine = "mujoco";
        activateEngineScene("mujoco");
        populateTask(tile.task in taskCatalog ? tile.task as TaskId : "relocate");
        resetSimulationForConfiguration();
        updateEngineUi();
        applyConfiguration();
        connectToSimulation(false, true);
        await waitForFirstFrame(60_000);
        return;
    }
    const task = tile.task as IsaacTask;
    if (selectedSimulationEngine !== "isaaclab") {
        selectedSimulationEngine = "isaaclab";
        activateEngineScene("isaaclab");
        updateEngineUi();
    }
    if (task === selectedIsaacTask) {
        resetSimulationForConfiguration();
        applyConfiguration();
        connectToSimulation(false, true);
    } else {
        await selectIsaacTask(task);
        if (selectedIsaacTask !== task) throw new Error(statusText.textContent || "Isaac Lab could not switch to this task.");
    }
    await waitForFirstFrame(120_000);
}
const environmentBuilder = initBuilder({root: aiBuilderView, url: backendHttpUrl, refreshBackend: refreshPublishedBackendUrl});
function setAssistantMode(mode: "chat" | "builder"): void {
    const builder = mode === "builder";
    aiAssistantPanel.classList.toggle("builder-mode", builder);
    aiBuilderView.hidden = !builder;
    aiModeChat.setAttribute("aria-selected", String(!builder));
    aiModeBuilder.setAttribute("aria-selected", String(builder));
    localStorage.setItem("mujocoweb-ai-assistant-mode", mode);
    if (builder) {
        // The Builder shows a lot at once: give it the large panel.
        aiAssistantPanel.classList.add("maximized");
        aiAssistantMaximizeButton.textContent = "↘";
        aiAssistantMaximizeButton.title = "Restore assistant";
        environmentBuilder.show();
    }
}
aiModeChat.addEventListener("click", () => setAssistantMode("chat"));
aiModeBuilder.addEventListener("click", () => setAssistantMode("builder"));
if (localStorage.getItem("mujocoweb-ai-assistant-mode") === "builder") {
    aiAssistantPanel.classList.add("builder-mode");
    aiBuilderView.hidden = false;
    aiModeChat.setAttribute("aria-selected", "false");
    aiModeBuilder.setAttribute("aria-selected", "true");
}
function updateFileSharingNote(): void {
    aiAssistantQuota.textContent = aiAssistantIncludeFile.checked
        ? `the open file will be shared with ${aiAssistantModel.value.startsWith("claude") ? "Anthropic" : "OpenAI"}`
        : "file sharing is off";
}
aiAssistantIncludeFile.addEventListener("change", updateFileSharingNote);
aiAssistantModel.addEventListener("change", () => {
    localStorage.setItem(ASSISTANT_MODEL_STORAGE_KEY, aiAssistantModel.value);
    updateFileSharingNote();
});
aiAssistantForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void sendAssistantMessage();
});
aiAssistantInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    void sendAssistantMessage();
});
window.setInterval(() => {
    if (document.querySelector("#demo-section")?.classList.contains("active")) void refreshEditorLogs(true);
}, 5000);

function showGeneratedObject(): void {
    if (!generatedObject) {
        generatedObjectCard.hidden = true;
        return;
    }
    generatedObjectName.textContent = generatedObject.name;
    generatedObjectSummary.textContent = generatedObject.summary;
    generatedObjectParts.textContent = `${generatedObject.parts.length} primitive${generatedObject.parts.length === 1 ? "" : "s"}`;
    generatedObjectCard.hidden = false;
}

async function generateObject(): Promise<void> {
    const description = objectPrompt.value.trim();
    if (description.length < 3) {
        generatorMessage.textContent = "Please describe the object in a little more detail.";
        objectPrompt.focus();
        return;
    }
    generateObjectButton.disabled = true;
    generateObjectButton.textContent = "Designing…";
    generatorMessage.textContent = "The AI is translating your idea into MuJoCo geometry.";
    try {
        await refreshPublishedBackendUrl();
        const response = await fetch(backendHttpUrl("/api/objects/generate"), {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({description}),
        });
        const data = await response.json() as GeneratedObject & {detail?: string};
        if (!response.ok) throw new Error(data.detail || "Object generation failed.");
        generatedObject = data;
        populateTask("relocate");
        showGeneratedObject();
        generatorMessage.textContent = "Ready. Apply the configuration, then start the simulation.";
    } catch (error) {
        generatorMessage.textContent = error instanceof Error ? error.message : "Object generation failed.";
    } finally {
        generateObjectButton.disabled = false;
        generateObjectButton.textContent = "Generate object";
    }
}

function taskIdFromPreset(value: string): TaskId {
    const taskId = value.replace("adroit-", "") as TaskId;
    return taskId in taskCatalog ? taskId : "relocate";
}

function populateTask(taskId: TaskId): void {
    const task = taskCatalog[taskId];
    selectedTaskId = taskId;
    robotPreset.value = task.robotPreset;
    policyPreset.value = task.policyPreset;
    robotFileInput.value = task.robotFile;
    policyFileInput.value = task.policyFile;
    fileValidationMessage.textContent = "";
}

function openSetupPanel(): void {
    lastFocusedElement = document.activeElement as HTMLElement;
    setupPanel.hidden = false;
    setupOverlay.hidden = false;
    document.body.classList.add("panel-open");
    requestAnimationFrame(() => {
        setupPanel.classList.add("open");
        setupOverlay.classList.add("open");
        closeSetupButton.focus();
    });
}

function closeSetupPanel(): void {
    setupPanel.classList.remove("open");
    setupOverlay.classList.remove("open");
    document.body.classList.remove("panel-open");
    window.setTimeout(() => {
        setupPanel.hidden = true;
        setupOverlay.hidden = true;
        lastFocusedElement?.focus();
    }, 220);
}

function validateConfiguration(): boolean {
    const robotFile = robotFileInput.value.trim();
    const policyFile = policyFileInput.value.trim();

    if (!robotFile.toLowerCase().endsWith(".xml")) {
        fileValidationMessage.textContent = "The robot model must be an XML file.";
        robotFileInput.focus();
        return false;
    }

    if (!/\.(pkl|pickle|pt|pth)$/i.test(policyFile)) {
        fileValidationMessage.textContent = "Use a .pkl, .pickle, .pt, or .pth policy file.";
        policyFileInput.focus();
        return false;
    }

    fileValidationMessage.textContent = "";
    return true;
}

function applyConfiguration(): void {
    updateIncubatorControls();
    if (!codeEditorPane.hidden && editorTaskKey && editorTaskKey !== currentTaskKey()) void loadEditorTree();
    window.setTimeout(() => { taskBoard?.refresh(); trainingProgress?.setTask(selectedSimulationEngine, selectedSimulationEngine === "isaaclab" ? selectedIsaacTask : selectedTaskId); }, 0);
    const graspTest = selectedSimulationEngine === "isaaclab" && selectedIsaacTask === "graspgen";
    document.querySelector<HTMLElement>("#graspVariationControls")!.hidden = !graspTest;
    policyEvaluationControls.hidden = selectedSimulationEngine === "mujoco" || graspTest || selectedIsaacTask === "rack_vision" || selectedIsaacTask === "rack_five" || selectedIsaacTask === "incubator" || isCellLabTask(selectedIsaacTask);
    const robotFile = robotFileInput.value.trim();
    const policyFile = policyFileInput.value.trim();
    robotFileDisplay.textContent = robotFile;
    policyFileDisplay.textContent = policyFile;
    const task = taskCatalog[selectedTaskId];
    configurationSummary.textContent = selectedSimulationEngine === "isaaclab"
        ? selectedIsaacTask === "cell_lab_incubator"
            ? "NVIDIA Isaac Lab · Cell culture laboratory · Tube → Incubator · Physical grasp + IK · Automatic doors"
        : selectedIsaacTask === "cell_lab"
            ? "NVIDIA Isaac Lab · Cell culture laboratory · Physical Cube Lift + IK · Fixed background equipment"
        : selectedIsaacTask === "incubator"
            ? "NVIDIA Isaac Lab · Rack → Incubator · Cyan tube pickup · Physical grasp + IK · Automatic door"
        : selectedIsaacTask === "rack_five"
            ? "NVIDIA Isaac Lab · Five tubes + incubator · Articulated door · Scene preview"
        : selectedIsaacTask === "rack_vision"
            ? "NVIDIA Isaac Lab · RGB-D marker perception → upright tube rack insertion"
        : selectedIsaacTask === "rack_insert"
            ? "NVIDIA Isaac Lab · Upright tube rack insertion · Exact mesh collider"
        : selectedIsaacTask === "graspgen"
            ? "NVIDIA GraspGenX · Pretrained tube grasp + Lula IK · Physical contacts"
        : selectedIsaacTask === "vision"
            ? "NVIDIA Isaac Lab · Franka Cube Lift Vision · Stereo RGB pose estimate"
            : selectedIsaacTask === "labware_lift"
                ? "NVIDIA Isaac Lab · Franka Test Tube Lift · Reach, grasp and raise"
            : selectedIsaacTask === "labware"
                ? "NVIDIA Isaac Lab · Franka Labware Placement · Test tube and rack"
                : selectedIsaacTask !== "state"
                ? `NVIDIA Isaac Lab · ${isaacTaskName(selectedIsaacTask)}`
                : "NVIDIA Isaac Lab · Franka Cube Lift · GPU PhysX + RTX"
        : `${task.name} · ${policyFile}`;
    if (selectedSimulationEngine === "mujoco" && generatedObject && selectedTaskId === "relocate") {
        configurationSummary.textContent = `${task.name} · ${generatedObject.name}`;
    }
    interactionHint.textContent = selectedSimulationEngine === "isaaclab"
        ? selectedIsaacTask === "cell_lab_incubator"
            ? "Cyan tube → benchtop incubator · four tubes stay in the rack · Reset to repeat · Inspect incubator after completion · IK, not neural"
        : selectedIsaacTask === "cell_lab"
            ? "Cell culture lab · Cube pickup + lift (IK, not neural) · Reset to repeat · Lab overview / Workbench below the scene"
        : selectedIsaacTask === "incubator"
            ? "Rack → Incubator · cyan tube from the front-left opening · four tubes stay in the rack · Reset to repeat · IK, not neural"
        : selectedIsaacTask === "rack_five"
            ? "Five tubes + incubator · Open/close door below the scene · Reset restores tubes and closes door · no autonomous policy yet"
        : selectedIsaacTask === "rack_vision"
            ? "Vision reference · RGB-D cameras + markers · static rack calibrated from images · no direct object/rack pose access"
        : selectedIsaacTask === "rack_insert"
            ? "Upright insertion · automatic contact-aware IK reference in Load policy · Reset to repeat · PPO/BC also available"
        : selectedIsaacTask === "graspgen"
            ? "Pretrained grasp + IK · picks a horizontal tube from its supports · Reset to repeat"
        : selectedIsaacTask === "vision"
            ? "Vision task · cube XYZ is triangulated from two RGB cameras, never read directly by the actor"
            : selectedIsaacTask === "labware_lift"
                ? "Test Tube Lift · reach, grasp and raise the tube at least 7 cm"
            : selectedIsaacTask === "labware"
                ? "Labware task · grasp the test tube and place it upright in the rack slot"
                : selectedIsaacTask !== "state"
                ? isaacTask(selectedIsaacTask)?.detail ?? ""
                : "Isaac Lab GPU preview · state-based Franka Cube Lift"
        : task.interactive
            ? "Click on the simulation window to set target positions for the robotic hand"
            : `${task.name} runs autonomously with its trained DAPG policy`;
    localStorage.setItem("mujocoweb-configuration", JSON.stringify({
        engine: selectedSimulationEngine,
        isaacTask: selectedIsaacTask,
        taskId: selectedTaskId,
        robotFile,
        policyFile,
        generatedObject,
    }));
}

function resetSimulationForConfiguration(): void {
    configurationVersion += 1;
    const previousSocket = socket;
    socket = null;
    previousSocket?.close(1000, "Configuration changed");
    isPaused = false;
    activePointers.clear();
    cameraDrag = null;
    pinchDistance = null;
    cameraGestureMoved = false;
    suppressSimulationClick = false;
    simulationImage.onload = null;
    simulationImage.removeAttribute("src");
    simulationImage.classList.remove("visible");
    placeholder.classList.remove("hidden");
    placeholderMessage.textContent = "Press \"Start Simulation\" to begin";
    setSimulationWait(null);
    if (currentImageUrl) {
        URL.revokeObjectURL(currentImageUrl);
        currentImageUrl = null;
    }
    episodeValue.textContent = "—";
    stepValue.textContent = "—";
    rewardValue.textContent = "—";
    timeValue.textContent = "—";
    resetCameraButton.disabled = true;
    startButton.disabled = false;
    episodeResetButton.disabled = true;
    updatePlaybackButton();
    setStatus("Ready to start with the new configuration", "idle");
}

function resetConfiguration(): void {
    generatedObject = null;
    objectPrompt.value = "";
    generatorMessage.textContent = "";
    showGeneratedObject();
    populateTask("relocate");
}

async function syncIsaacTaskSelection(): Promise<void> {
    if (selectedSimulationEngine !== "isaaclab" || isaacTaskSelect.disabled) return;
    try {
        const result = await trainingRequest<{task?: IsaacTask}>("/isaac-task");
        if (!isIsaacTask(result.task)) return; // brand new: the task list is about to arrive
        const backendTask = result.task;
        if (backendTask === selectedIsaacTask) return;
        selectedIsaacTask = backendTask;
        isaacTaskSelect.value = backendTask;
        applyConfiguration();
        updateTrainingUi();
        visionSensorPanel.hidden = backendTask !== "vision" && backendTask !== "rack_vision";
        await refreshCheckpoints();
    } catch {
        // The simulation connection will surface backend availability errors.
    }
}

function updateEngineUi(): void {
    updateIncubatorControls();
    window.setTimeout(() => { taskBoard?.refresh(); trainingProgress?.setTask(selectedSimulationEngine, selectedSimulationEngine === "isaaclab" ? selectedIsaacTask : selectedTaskId); }, 0);
    simulationEngineSelect.value = selectedSimulationEngine;
    isaacTaskSelect.value = selectedIsaacTask;
    const usesMujoco = selectedSimulationEngine === "mujoco";
    document.querySelectorAll<HTMLButtonElement>("[data-live-asset], [data-scene-asset]").forEach((button) => {
        const asset = button.dataset.liveAsset ?? button.dataset.sceneAsset ?? "box";
        const supported = usesMujoco
            ? ["box", "sphere", "cylinder", "hammer"].includes(asset)
            : ["box", "sphere", "cylinder", "kuka_allegro"].includes(asset);
        button.disabled = !supported;
        if (button.dataset.liveAsset) button.draggable = supported;
    });
    cameraHelp.textContent = "Left-drag to orbit · Middle-drag or Shift-drag to pan · Scroll or pinch to zoom";
    trainingButton.disabled = false;
    isaacDesktopButton.hidden = usesMujoco;
    isaacDesktopButton.disabled = usesMujoco;
    trainingButton.dataset.tip = usesMujoco ? "Training: DAPG on the backend computer" : "Training: parallel Isaac Lab on the backend computer";
    trainingButton.setAttribute("aria-label", trainingButton.dataset.tip);
    checkpointToolbar.hidden = usesMujoco;
    policyEvaluationControls.hidden = usesMujoco || selectedIsaacTask === "graspgen" || selectedIsaacTask === "rack_vision" || selectedIsaacTask === "rack_five" || selectedIsaacTask === "incubator" || isCellLabTask(selectedIsaacTask);
    document.querySelector<HTMLElement>("#graspVariationControls")!.hidden = usesMujoco || selectedIsaacTask !== "graspgen";
    episodeResetButton.hidden = usesMujoco;
    episodeResetButton.disabled = usesMujoco || !socket || socket.readyState !== WebSocket.OPEN || demoRecording;
    isaacTaskSelect.hidden = usesMujoco;
    visionSensorPanel.hidden = usesMujoco || (selectedIsaacTask !== "vision" && selectedIsaacTask !== "rack_vision");
    selectedTrainingRun = "";
    updateTrainingUi();
    if (!trainingPanel.hidden) void refreshTrainingRuns();
    if (!usesMujoco) {
        void refreshCheckpoints();
        void refreshDemos();
        void syncIsaacTaskSelection();
    }
    resetCameraButton.disabled = !socket || socket.readyState !== WebSocket.OPEN;
    updateEditorEngineUi();
}

try {
    const storedConfiguration = localStorage.getItem("mujocoweb-configuration");
    if (storedConfiguration) {
        const parsed = JSON.parse(storedConfiguration) as Partial<typeof defaultConfiguration> & {generatedObject?: GeneratedObject};
        selectedSimulationEngine = parsed.engine === "mujoco" ? "mujoco" : "isaaclab";
        selectedIsaacTask = isIsaacTask(parsed.isaacTask) ? parsed.isaacTask : "state";
        activateEngineScene(selectedSimulationEngine);
        const storedTask = parsed.taskId && parsed.taskId in taskCatalog
            ? parsed.taskId as TaskId
            : "relocate";
        populateTask(storedTask);
        robotFileInput.value = parsed.robotFile ?? taskCatalog[storedTask].robotFile;
        policyFileInput.value = parsed.policyFile ?? taskCatalog[storedTask].policyFile;
        generatedObject = parsed.generatedObject ?? null;
        showGeneratedObject();
        applyConfiguration();
    }
} catch {
    localStorage.removeItem("mujocoweb-configuration");
}
updateEngineUi();
applyConfiguration();

function setStatus(
    text: string,
    state: "idle" | "connecting" | "connected" | "error",
): void {
    statusText.textContent = text;
    statusIndicator.className = `status-indicator ${state}`;
    if (state === "error" || state === "idle") setSimulationWait(null); // nothing is on its way any more
}

function handleSimulationClick(event: MouseEvent): void {
    if (suppressSimulationClick) {
        suppressSimulationClick = false;
        return;
    }
    if (editorPreviewActive || selectedSimulationEngine !== "mujoco") return;
    if (!taskCatalog[selectedTaskId].interactive) {
        return;
    }

    if (!socket || socket.readyState !== WebSocket.OPEN) {
        console.warn("Cannot send target: WebSocket is not connected.");
        return;
    }

    const rect = simulationImage.getBoundingClientRect();

    const displayedX = event.clientX - rect.left;
    const displayedY = event.clientY - rect.top;

    const u = displayedX / rect.width;
    const v = displayedY / rect.height;

    if (u < 0 || u > 1 || v < 0 || v > 1) {
        return;
    }

    socket.send(
        JSON.stringify({
            type: "set_target",
            u,
            v,
        }),
    );

    console.log("Sent target position:", { u, v });
}

function projectScenePoint(position: number[]): {x: number; y: number} | null {
    if (!renderCamera || !simulationImage.naturalWidth || !simulationImage.naturalHeight) return null;
    const camera = renderCamera;
    const right = renderCameraRight(camera);
    const relative = position.map((value, i) => value - camera.position[i]);
    const dot = (a: number[], b: number[]) => a.reduce((sum, value, i) => sum + value * b[i], 0);
    const depth = dot(relative, camera.forward);
    if (depth <= 0) return null;
    const aspect = simulationImage.naturalWidth / simulationImage.naturalHeight;
    const halfWidth = aspect * (camera.top - camera.bottom) / 2;
    const u = (dot(relative, right) * camera.near / depth - camera.center) / (2 * halfWidth) + 0.5;
    const v = 1 - (dot(relative, camera.up) * camera.near / depth - camera.bottom) / (camera.top - camera.bottom);
    const rect = simulationImage.getBoundingClientRect();
    const scale = Math.min(rect.width / simulationImage.naturalWidth, rect.height / simulationImage.naturalHeight);
    const width = simulationImage.naturalWidth * scale;
    const height = simulationImage.naturalHeight * scale;
    const windowRect = simulationWindow.getBoundingClientRect();
    return {x: rect.left + (rect.width - width) / 2 + u * width - windowRect.left, y: rect.top + (rect.height - height) / 2 + v * height - windowRect.top};
}

function renderCameraRight(camera: RenderCamera): number[] {
    const [fx, fy, fz] = camera.forward;
    const [ux, uy, uz] = camera.up;
    const right = [fy * uz - fz * uy, fz * ux - fx * uz, fx * uy - fy * ux];
    const length = Math.hypot(...right);
    return right.map((value) => value / length);
}

function renderSceneGizmo(): void {
    const asset = sceneAssets[selectedSceneAsset];
    const center = asset && editorPreviewActive ? projectScenePoint(asset.position) : null;
    sceneGizmo.hidden = !center;
    if (!center) return;
    const isaacSelection = selectedSimulationEngine === "isaaclab";
    sceneGizmo.classList.toggle("selection-only", isaacSelection);
    sceneGizmoName.textContent = asset.id;
    const bounds = simulationWindow.getBoundingClientRect();
    sceneGizmoAxes.setAttribute("viewBox", `0 0 ${bounds.width} ${bounds.height}`);
    const colors = ["#ef4444", "#22c55e", "#3b82f6"];
    const labels = ["X", "Y", "Z"];
    const basis = [[0.16, 0, 0], [0, 0.16, 0], [0, 0, 0.16]];
    const axes = basis.map((offset, axis) => {
        const end = projectScenePoint(asset.position.map((value, i) => value + offset[i]));
        if (!end) return "";
        const dx = end.x - center.x;
        const dy = end.y - center.y;
        const length = Math.hypot(dx, dy) || 1;
        const x = center.x + dx / length * 64;
        const y = center.y + dy / length * 64;
        return `<g data-axis="${axis}"><line x1="${center.x}" y1="${center.y}" x2="${x}" y2="${y}" stroke="transparent" stroke-width="24"/><line x1="${center.x}" y1="${center.y}" x2="${x}" y2="${y}" stroke="${colors[axis]}" stroke-width="4" marker-end="url(#gizmoArrow)"/><circle cx="${x}" cy="${y}" r="13" fill="${colors[axis]}"/><text x="${x}" y="${y + 4}" text-anchor="middle" fill="white" font-size="12" font-weight="bold">${labels[axis]}</text></g>`;
    }).join("");
    sceneGizmoAxes.innerHTML = isaacSelection
        ? `<circle cx="${center.x}" cy="${center.y}" r="18" fill="rgba(163,230,53,.14)" stroke="#a3e635" stroke-width="3"/><circle cx="${center.x}" cy="${center.y}" r="3" fill="#d9f99d"/>`
        : `<defs><marker id="gizmoArrow" markerWidth="5" markerHeight="5" refX="3" refY="2.5" orient="auto"><path d="M0 0 L5 2.5 L0 5 Z" fill="white"/></marker></defs><circle cx="${center.x}" cy="${center.y}" r="10" fill="#fafafa" stroke="#18181b" stroke-width="3"/>${axes}`;
    const toolbar = sceneGizmo.querySelector<HTMLElement>(".scene-gizmo-toolbar")!;
    toolbar.style.left = `${Math.max(8, Math.min(bounds.width - 190, center.x - 85))}px`;
    toolbar.style.top = `${Math.max(8, center.y - 112)}px`;
}

function sceneAssetAt(clientX: number, clientY: number): number {
    const bounds = simulationWindow.getBoundingClientRect();
    const x = clientX - bounds.left;
    const y = clientY - bounds.top;
    let nearest = -1;
    let nearestScore = 1;
    sceneAssets.forEach((asset, index) => {
        const point = projectScenePoint(asset.position);
        if (!point) return;
        const separation = Math.hypot(point.x - x, point.y - y);
        let hitRadius = asset.asset === "kuka_allegro" ? 120 : 35;
        if (asset.asset !== "kuka_allegro") {
            const extents = asset.scale.map((value, axis) => {
                const endpoint = projectScenePoint(asset.position.map((position, i) => position + (i === axis ? value : 0)));
                return endpoint ? Math.hypot(endpoint.x - point.x, endpoint.y - point.y) : 0;
            });
            hitRadius = Math.max(28, Math.min(80, Math.max(...extents) + 14));
        }
        const score = separation / hitRadius;
        if (score < nearestScore) { nearestScore = score; nearest = index; }
    });
    return nearest;
}

function pickSceneAsset(event: {clientX: number; clientY: number}): boolean {
    selectedSceneAsset = sceneAssetAt(event.clientX, event.clientY);
    renderSceneGizmo();
    return selectedSceneAsset >= 0;
}

function updateSceneAssetHover(event: PointerEvent): void {
    if (!editorPreviewActive || event.buttons !== 0 || draggedSceneAsset) {
        sceneHoverIndicator.hidden = true;
        return;
    }
    const index = sceneAssetAt(event.clientX, event.clientY);
    const point = index >= 0 ? projectScenePoint(sceneAssets[index].position) : null;
    sceneHoverIndicator.hidden = !point;
    if (!point) return;
    sceneHoverIndicator.style.left = `${point.x}px`;
    sceneHoverIndicator.style.top = `${point.y}px`;
    sceneHoverIndicator.title = sceneAssets[index].id;
}

function closeSceneContextMenu(): void {
    sceneContextMenu.hidden = true;
}

function removeSelectedSceneAsset(): void {
    if (selectedSceneAsset < 0 || selectedSceneAsset >= sceneAssets.length) return;
    const [removed] = sceneAssets.splice(selectedSceneAsset, 1);
    selectedSceneAsset = -1;
    closeSceneContextMenu();
    renderSceneDraft();
    renderSceneGizmo();

    if (selectedSimulationEngine === "isaaclab") {
        sendSimulationCommand({type: "scene_replace", assets: isaacScenePayload()});
        setStatus(`${removed.id} deleted from the scene`, "connected");
    } else if (editorPreviewActive && socket) {
        const previous = socket;
        socket = null;
        previous.close();
        window.setTimeout(() => connectToSimulation(false, true), 180);
        setStatus(`${removed.id} deleted — updating GPU editor scene…`, "connecting");
    }
    sceneMessage.textContent = `${removed.id} was removed. Save the scene to keep this change.`;
}

function sendSimulationCommand(command: Record<string, unknown>): boolean {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(command));
    return true;
}

let demoRecording = false;
let demoPlaybackActive = false;
const demoKeys = new Set<string>();

function currentDemoControl(): {movement: number[]; gripper: number} {
    const pressed = (...keys: string[]) => keys.some((key) => demoKeys.has(key));
    const axis = (positive: string[], negative: string[]) => Number(pressed(...positive)) - Number(pressed(...negative));
    return {
        movement: [axis(["ArrowRight", "w"], ["ArrowLeft", "s"]), axis(["ArrowUp", "a"], ["ArrowDown", "d"]), axis(["PageUp", "e"], ["PageDown", "q"])],
        gripper: demoKeys.has("o") ? 1 : demoKeys.has("i") ? -1 : 0,
    };
}

function sendDemoControl(): void {
    if (!demoRecording) return;
    sendSimulationCommand({type: "demo_control", user: sceneUserInput.value || "Guest", name: demoNameInput.value || "Demo", ...currentDemoControl()});
}

async function refreshDemos(): Promise<void> {
    const user = encodeURIComponent(sceneUserInput.value.trim() || "Guest");
    try {
        const response = await fetch(backendHttpUrl(`/api/isaac/demos/${user}`), {cache: "no-store"});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json() as {demos?: DemoRecord[]};
        availableDemos = data.demos ?? [];
        policyEvaluationDemos = [...availableDemos];
        if (!availableDemos.some((demo) => demo.id === selectedDemoId)) selectedDemoId = availableDemos[0]?.id ?? "";
        renderDemoLibrary();
        renderTrainingDemoOptions();
        renderPolicyEvaluationOptions();
        void refreshCheckpointDemonstrations();
    } catch (error) {
        demoMessage.textContent = `Could not load demonstrations: ${error instanceof Error ? error.message : String(error)}`;
    }
}

async function refreshCheckpointDemonstrations(): Promise<void> {
    policyEvaluationDemos = [...availableDemos];
    const checkpoint = availablePolicyCheckpoints.find((item) => item.id === activePolicyCheckpoint);
    if (!checkpoint) {
        renderPolicyEvaluationOptions();
        return;
    }
    try {
        const result = await trainingRequest<{runs: TrainingRun[]}>(`/runs?engine=isaaclab&isaac_task=${selectedIsaacTask}`);
        const run = result.runs.find((item) => item.id === checkpoint.run_id);
        const ids = run?.config.demo_ids ?? [];
        for (const id of ids) {
            if (policyEvaluationDemos.some((demo) => demo.id === id)) continue;
            const separator = id.indexOf("/");
            if (separator < 1) continue;
            const user = id.slice(0, separator);
            const response = await fetch(backendHttpUrl(`/api/isaac/demos/${encodeURIComponent(user)}`), {cache: "no-store"});
            if (!response.ok) continue;
            const data = await response.json() as {demos?: DemoRecord[]};
            const demo = data.demos?.find((candidate) => candidate.id === id);
            if (demo) policyEvaluationDemos.push({...demo, user});
        }
    } catch {
        // The current user's compatible demos remain available as a fallback.
    }
    renderPolicyEvaluationOptions();
}

function renderPolicyEvaluationOptions(): void {
    const compatible = policyEvaluationDemos.filter((demo) => demo.task === selectedIsaacTask);
    const previous = policyEvaluationDemoSelect.value || selectedDemoId;
    policyEvaluationDemoSelect.replaceChildren(
        ...(compatible.length
            ? compatible.map((demo) => {
                const owner = demo.user ?? demo.id.split("/", 1)[0];
                return new Option(`${demo.name} · ${owner} · ${demo.duration.toFixed(1)} s`, demo.id);
            })
            : [new Option("No compatible demonstration", "")]),
    );
    policyEvaluationDemoSelect.value = compatible.some((demo) => demo.id === previous)
        ? previous
        : compatible[0]?.id ?? "";
    if (policyEvaluationDemoSelect.value) selectedDemoId = policyEvaluationDemoSelect.value;
    policyEvaluationLoadButton.disabled = !policyEvaluationDemoSelect.value || !activePolicyCheckpoint;
    if (policyEvaluationLoadButton.disabled && policyEvaluationActive) {
        policyEvaluationActive = false;
        policyEvaluationLoadButton.setAttribute("aria-pressed", "false");
        policyEvaluationLoadButton.textContent = "Activate demo";
        policyEvaluationControls.classList.remove("active");
    }
    policyEvaluationLoadButton.title = !activePolicyCheckpoint
        ? "Load a trained policy first"
        : "Restore this demonstration start and pause before evaluation";
}

function renderTrainingDemoOptions(): void {
    const selected = new Set(Array.from(trainingDemosSelect.selectedOptions, (option) => option.value));
    const compatible = availableDemos.filter((demo) => demo.task === selectedIsaacTask);
    trainingDemosSelect.replaceChildren(...compatible.map((demo) => {
        const option = new Option(`${demo.name} · ${demo.steps} steps`, demo.id);
        option.selected = selected.has(demo.id);
        return option;
    }));
    trainingDemosSelect.disabled = compatible.length === 0;
    trainingDemosSelect.title = compatible.length
        ? "Selected demonstrations are imitated before PPO reinforcement learning starts."
        : "No demonstrations recorded for the selected Isaac Lab task and user.";
    trainingBcEpochs.disabled = trainingDemosSelect.selectedOptions.length === 0;
}

function demoApiPath(id: string): string {
    const separator = id.indexOf("/");
    if (separator < 1) throw new Error("Invalid demonstration id");
    return `/api/isaac/demos/${encodeURIComponent(id.slice(0, separator))}/${encodeURIComponent(id.slice(separator + 1))}`;
}

function renderDemoLibrary(): void {
    demoLibraryLabel.textContent = availableDemos.length
        ? `Saved demonstrations · ${availableDemos.length}`
        : "Saved demonstrations · empty";
    demoPlayButton.disabled = !selectedDemoId;
    if (policyEvaluationDemoSelect.querySelector(`option[value="${CSS.escape(selectedDemoId)}"]`)) {
        policyEvaluationDemoSelect.value = selectedDemoId;
    }
    demoLibraryPanel.replaceChildren();
    if (!availableDemos.length) {
        const empty = document.createElement("p");
        empty.textContent = "No saved demonstrations yet.";
        demoLibraryPanel.append(empty);
        return;
    }
    for (const demo of availableDemos) {
        const row = document.createElement("div");
        row.className = "demo-library-row";
        row.classList.toggle("selected", demo.id === selectedDemoId);
        row.tabIndex = 0;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(demo.id === selectedDemoId));

        const input = document.createElement("input");
        input.value = demo.name;
        input.maxLength = 64;
        input.setAttribute("aria-label", `Rename ${demo.name}`);
        const details = document.createElement("span");
        details.textContent = `${demo.steps} steps · ${demo.duration.toFixed(1)} s${demo.task ? ` · ${demo.task}` : ""}`;
        const renameButton = document.createElement("button");
        renameButton.type = "button";
        renameButton.className = "secondary-button demo-rename-button";
        renameButton.textContent = "Rename";
        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "demo-delete-button";
        deleteButton.textContent = "🗑";
        deleteButton.title = `Delete ${demo.name}`;
        deleteButton.setAttribute("aria-label", `Delete ${demo.name}`);

        const select = () => {
            selectedDemoId = demo.id;
            renderDemoLibrary();
        };
        row.addEventListener("click", (event) => {
            if (!(event.target as HTMLElement).closest("input, button")) select();
        });
        row.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(); }
        });
        renameButton.addEventListener("click", async () => {
            const name = input.value.trim();
            if (!name) { demoMessage.textContent = "Please enter a demonstration name."; return; }
            renameButton.disabled = true;
            try {
                const response = await fetch(backendHttpUrl(demoApiPath(demo.id)), {
                    method: "PATCH", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name}),
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                demoMessage.textContent = `Renamed demonstration to “${name}”.`;
                await refreshDemos();
            } catch (error) {
                demoMessage.textContent = `Could not rename demonstration: ${error instanceof Error ? error.message : String(error)}`;
                renameButton.disabled = false;
            }
        });
        input.addEventListener("keydown", (event) => {
            if (event.key === "Enter") { event.preventDefault(); renameButton.click(); }
        });
        deleteButton.addEventListener("click", async () => {
            if (!window.confirm(`Delete the demonstration “${demo.name}”?`)) return;
            deleteButton.disabled = true;
            try {
                const response = await fetch(backendHttpUrl(demoApiPath(demo.id)), {method: "DELETE"});
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                if (selectedDemoId === demo.id) selectedDemoId = "";
                demoMessage.textContent = `Deleted demonstration “${demo.name}”.`;
                await refreshDemos();
            } catch (error) {
                demoMessage.textContent = `Could not delete demonstration: ${error instanceof Error ? error.message : String(error)}`;
                deleteButton.disabled = false;
            }
        });
        row.append(input, details, renameButton, deleteButton);
        demoLibraryPanel.append(row);
    }
}

function setDemoLibraryOpen(open: boolean): void {
    demoLibraryPanel.hidden = !open;
    demoLibraryToggle.setAttribute("aria-expanded", String(open));
    demoLibraryChevron.textContent = open ? "▴" : "▾";
}

function setDemoPanelOpen(open: boolean): void {
    demoPanel.hidden = !open;
    demoModeButton.setAttribute("aria-expanded", String(open));
    if (open) void refreshDemos();
}

function startDemoRecording(): void {
    if (selectedSimulationEngine !== "isaaclab") {
        demoMessage.textContent = "Demonstration control is currently available for Isaac Lab only.";
        return;
    }
    if (!sendSimulationCommand({type: "demo_start", user: sceneUserInput.value || "Guest", name: demoNameInput.value || "Demo"})) {
        demoMessage.textContent = "Connect the Isaac Lab simulation first.";
        return;
    }
    demoRecording = true;
    episodeResetButton.disabled = true;
    demoRecordButton.disabled = true;
    demoStopButton.disabled = false;
    demoMessage.textContent = "Recording without a time limit · WASD + Q/E move; O opens and I closes the gripper.";
}

function stopDemoRecording(): void {
    if (!demoRecording) return;
    demoKeys.clear();
    sendSimulationCommand({type: "demo_control", movement: [0, 0, 0], gripper: 0, user: sceneUserInput.value || "Guest", name: demoNameInput.value || "Demo"});
    sendSimulationCommand({type: "demo_stop", user: sceneUserInput.value || "Guest", name: demoNameInput.value || "Demo"});
    demoRecording = false;
    episodeResetButton.disabled = !socket || socket.readyState !== WebSocket.OPEN;
    demoRecordButton.disabled = false;
    demoStopButton.disabled = true;
    demoMessage.textContent = "Demonstration saved. Refreshing library…";
    window.setTimeout(() => void refreshDemos(), 700);
}

function isaacScenePayload(): SceneAsset[] {
    const supported = new Set(["box", "sphere", "cylinder", "kuka_allegro"]);
    const hideDefaultCube = selectedIsaacTask !== "state" && selectedIsaacTask !== "vision";
    return sceneAssets
        .filter((asset) => supported.has(asset.asset) && !(hideDefaultCube && asset.id === "training-cube"))
        .map((asset) => {
        const kuka = asset.asset === "kuka_allegro";
        return {
            ...asset,
            position: kuka
                ? [
                    Math.max(-1, Math.min(1.25, asset.position[0])),
                    Math.max(-1, Math.min(1, asset.position[1])),
                    Math.max(0, Math.min(0.5, asset.position[2])),
                ]
                : [
                    Math.max(0.02, Math.min(0.98, asset.position[0])),
                    Math.max(-0.45, Math.min(0.45, asset.position[1])),
                    Math.max(0, Math.min(0.6, asset.position[2])),
                ],
            rotation: asset.rotation.map((value) => Math.max(-360, Math.min(360, value))),
            scale: kuka ? [1, 1, 1] : asset.scale.map((value) => Math.max(0.001, Math.min(0.25, value))),
            color: asset.color.map((value) => Math.max(0, Math.min(1, value))),
        };
    });
}

function togglePause(): void {
    const nextPaused = !isPaused;
    if (!nextPaused && policyEvaluationActive) {
        restoreActivePolicyEvaluation(false);
    }
    if (!sendSimulationCommand({type: "set_paused", paused: nextPaused})) return;
    pendingPauseState = nextPaused;
    isPaused = nextPaused;
    updatePlaybackButton();
    setStatus(isPaused ? "Simulation stopped" : "Simulation running", "connected");
}

function restoreActivePolicyEvaluation(pauseAfterLoad: boolean): boolean {
    const demoId = policyEvaluationDemoSelect.value;
    if (!demoId || selectedSimulationEngine !== "isaaclab") {
        setStatus("Select a compatible demonstration first", "error");
        return false;
    }
    const variationCm = Number(policyEvaluationVariation.value);
    const sent = sendSimulationCommand({
        type: "policy_evaluate",
        id: demoId,
        position_variation: variationCm / 100,
        pause_after_load: pauseAfterLoad,
    });
    if (sent) {
        setStatus(variationCm === 0
            ? "Starting from the exact demonstration state"
            : `Starting from the demonstration with up to ±${variationCm.toFixed(1)} cm variation`, "connected");
    }
    return sent;
}

function setPolicyEvaluationActive(active: boolean): void {
    policyEvaluationActive = active;
    policyEvaluationLoadButton.setAttribute("aria-pressed", String(active));
    policyEvaluationLoadButton.textContent = active ? "Demo active" : "Activate demo";
    policyEvaluationControls.classList.toggle("active", active);
    setStatus(active
        ? "Demo start enabled — Start and Reset will use this recorded state"
        : "Demo start disabled — Start and Reset use the normal randomized environment", "connected");
}

function updatePlaybackButton(): void {
    const icon = startButton.querySelector<HTMLElement>(".playback-icon")!;
    const label = startButton.querySelector<HTMLElement>(".playback-label")!;
    const connected = socket?.readyState === WebSocket.OPEN;
    const runningSession = connected && (!editorPreviewActive || selectedSimulationEngine === "isaaclab");
    icon.className = `playback-icon ${runningSession && !isPaused ? "pause-icon" : "play-icon"}`;
    label.textContent = runningSession && !isPaused ? "Stop simulation" : "Start simulation";
    startButton.setAttribute("aria-label", label.textContent);
    sceneEditButton.hidden = !connected || editorPreviewActive;
}

function returnToSceneEditor(): void {
    if (!socket || socket.readyState !== WebSocket.OPEN || editorPreviewActive) return;
    const previous = socket;
    socket = null;
    isPaused = false;
    selectedSceneAsset = -1;
    closeSceneContextMenu();
    renderSceneGizmo();
    previous.close(1000, "Returning to scene editor");
    updatePlaybackButton();
    setStatus("Returning to scene editor…", "connecting");
    window.setTimeout(() => connectToSimulation(false, true), 150);
}

async function handlePlaybackButton(): Promise<void> {
    if (socket?.readyState === WebSocket.OPEN) {
        if (editorPreviewActive && selectedSimulationEngine !== "isaaclab") {
            editorPreviewActive = false;
            socket.close();
            window.setTimeout(() => connectToSimulation(false, false, true), 150);
            return;
        }
        togglePause();
    } else {
        const version = configurationVersion;
        startButton.disabled = true;
        await refreshPublishedBackendUrl();
        if (version !== configurationVersion) return;
        connectToSimulation();
    }
}

function beginCameraDrag(event: PointerEvent): void {
    const isPan = event.button === 1 || (event.button === 0 && event.shiftKey);
    if (!socket || socket.readyState !== WebSocket.OPEN || (event.button !== 0 && !isPan)) return;
    sceneHoverIndicator.hidden = true;
    if (!isPan && editorPreviewActive && pickSceneAsset(event)) { event.preventDefault(); return; }
    event.preventDefault();
    activePointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
    cameraGestureMoved = false;
    simulationImage.setPointerCapture(event.pointerId);
    if (activePointers.size === 1) {
        cameraDrag = {pointerId: event.pointerId, x: event.clientX, y: event.clientY, mode: isPan ? "pan" : "orbit"};
        pinchDistance = null;
    } else if (activePointers.size === 2) {
        const [first, second] = [...activePointers.values()];
        pinchDistance = Math.hypot(second.x - first.x, second.y - first.y);
        cameraDrag = null;
    }
}

function updateCameraDrag(event: PointerEvent): void {
    let previous = activePointers.get(event.pointerId);
    // Some browsers reserve middle-click for autoscroll and omit its initial
    // pointerdown. Recover as soon as movement reports the middle button held.
    if (!previous && event.pointerType === "mouse" && (event.buttons & 4) !== 0) {
        previous = {x: event.clientX, y: event.clientY};
        activePointers.set(event.pointerId, previous);
        cameraDrag = {pointerId: event.pointerId, x: event.clientX, y: event.clientY, mode: "pan"};
        cameraGestureMoved = false;
        if (!simulationImage.hasPointerCapture(event.pointerId)) simulationImage.setPointerCapture(event.pointerId);
    }
    if (!previous) return;
    event.preventDefault();
    activePointers.set(event.pointerId, {x: event.clientX, y: event.clientY});

    if (activePointers.size >= 2) {
        const [first, second] = [...activePointers.values()];
        const nextDistance = Math.hypot(second.x - first.x, second.y - first.y);
        if (pinchDistance !== null && Math.abs(nextDistance - pinchDistance) >= 1) {
            cameraGestureMoved = true;
            sendSimulationCommand({type: "camera_zoom", delta: (pinchDistance - nextDistance) / 35});
        }
        pinchDistance = nextDistance;
        return;
    }

    if (!cameraDrag || cameraDrag.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - cameraDrag.x;
    const deltaY = event.clientY - cameraDrag.y;
    cameraDrag.x = event.clientX;
    cameraDrag.y = event.clientY;
    if (Math.abs(deltaX) + Math.abs(deltaY) < 1) return;
    cameraGestureMoved = true;
    sendSimulationCommand({type: cameraDrag.mode === "pan" ? "camera_pan" : "camera_orbit", deltaX, deltaY});
}

function endCameraDrag(event: PointerEvent): void {
    if (!activePointers.has(event.pointerId)) return;
    event.preventDefault();
    activePointers.delete(event.pointerId);
    suppressSimulationClick = cameraGestureMoved;
    if (simulationImage.hasPointerCapture(event.pointerId)) {
        simulationImage.releasePointerCapture(event.pointerId);
    }
    if (activePointers.size === 1) {
        const [pointerId, point] = [...activePointers.entries()][0];
        cameraDrag = {pointerId, x: point.x, y: point.y, mode: "orbit"};
        pinchDistance = null;
    } else if (activePointers.size === 0) {
        cameraDrag = null;
        pinchDistance = null;
        cameraGestureMoved = false;
    }
}

/** False on the empty margins that the picture leaves inside its box. */
function isOnPicture(event: MouseEvent): boolean {
    const {naturalWidth, naturalHeight} = simulationImage;
    // With the editor or log open the picture covers the whole box.
    if (!naturalWidth || !naturalHeight || getComputedStyle(simulationImage).objectFit !== "contain") return true;
    const rect = simulationImage.getBoundingClientRect();
    const scale = Math.min(rect.width / naturalWidth, rect.height / naturalHeight);
    return Math.abs(event.clientX - (rect.left + rect.width / 2)) <= naturalWidth * scale / 2
        && Math.abs(event.clientY - (rect.top + rect.height / 2)) <= naturalHeight * scale / 2;
}

function zoomCamera(event: WheelEvent): void {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (!isOnPicture(event)) return; // the page scrolls as usual
    event.preventDefault();
    sendSimulationCommand({type: "camera_zoom", delta: Math.sign(event.deltaY)});
}

function connectToSimulation(fallbackAttempt = false, editorPreview = false, runEditedScene = false): void {
    if (
        socket &&
        (socket.readyState === WebSocket.OPEN ||
            socket.readyState === WebSocket.CONNECTING)
    ) {
        return;
    }

    setStatus("Connecting to Python backend…", "connecting");
    startButton.disabled = true;
    if (!placeholder.classList.contains("hidden")) {
        const learn = `sim:connect:${selectedSimulationEngine}`;
        setSimulationWait({title: "Connecting to the simulation", reason: "The home PC is preparing the first picture.",
            since: Date.now(), seconds: expected(learn, 5), learn}, simulationWait !== null);
    }

    const websocketUrl = backendWebSocketUrl("/ws/simulation");
    websocketUrl.searchParams.set("engine", selectedSimulationEngine);
    // The scene editor currently builds XML from DAPG_relocate.xml. A run
    // launched from that editor must therefore use the matching Relocate task,
    // even if the Experiment setup was previously set to another task.
    websocketUrl.searchParams.set("task", editorPreview || runEditedScene ? "relocate" : selectedTaskId);
    if (selectedSimulationEngine === "mujoco" && (editorPreview || runEditedScene)) {
        // The editor preview and a run started from it share the same asset list.
        // Only the former remains in static editing mode.
        websocketUrl.searchParams.set("scene", JSON.stringify(sceneAssets));
    }
    if (selectedSimulationEngine === "mujoco" && editorPreview) {
        websocketUrl.searchParams.set("editor", "1");
    } else if (selectedSimulationEngine === "mujoco" && generatedObject && selectedTaskId === "relocate") {
        websocketUrl.searchParams.set("object", JSON.stringify(generatedObject));
    }
    if (selectedSimulationEngine === "mujoco" && (editorPreview || runEditedScene) && previewCamera) {
        websocketUrl.searchParams.set("camera", JSON.stringify(previewCamera));
    }

    console.log("Connecting to WebSocket:", websocketUrl);
    const connection = new WebSocket(websocketUrl.toString());
    editorPreviewActive = editorPreview;
    previewCamera = null;
    renderCamera = null;
    sceneDropPreview.hidden = true;
    socket = connection;
    let connectionOpened = false;

    connection.binaryType = "blob";

    connection.onopen = () => {
        if (socket !== connection) return;
        connectionOpened = true;
        console.log("WebSocket opened:", websocketUrl);
        setStatus("Connected", "connected");
        startButton.disabled = false;
        updatePlaybackButton();
        resetCameraButton.disabled = false;
        updateIncubatorControls();
        episodeResetButton.disabled = selectedSimulationEngine !== "isaaclab" || demoRecording;
        captureEvent(editorPreview ? "scene_editor_opened" : "simulation_started", {
            engine: selectedSimulationEngine,
            task: selectedTaskId,
            edited_scene: runEditedScene,
            fallback: fallbackAttempt,
        });
        if (selectedSimulationEngine === "isaaclab") {
            sendSimulationCommand({type: "scene_replace", assets: isaacScenePayload()});
            if (policyEvaluationActive && restoreActivePolicyEvaluation(false)) {
                sendSimulationCommand({type: "set_paused", paused: false});
            }
        }
    };

    connection.onerror = (event) => {
        if (socket !== connection) return;
        console.error("WebSocket error:", event);
        if (backendUrl === RENDER_BACKEND_URL || fallbackAttempt) {
            setStatus("WebSocket connection failed", "error");
        }
    };

    connection.onclose = (event) => {
        if (socket !== connection) return;
        console.log("WebSocket closed:", {
            code: event.code,
            reason: event.reason,
            wasClean: event.wasClean,
        });

        socket = null;
        isPaused = false;
        pendingPauseState = null;
        updatePlaybackButton();
        updateIncubatorControls();
        resetCameraButton.disabled = true;
        episodeResetButton.disabled = true;
        startButton.disabled = false;

        if (!connectionOpened && !fallbackAttempt && backendUrl !== RENDER_BACKEND_URL) {
            backendUrl = RENDER_BACKEND_URL;
            if (selectedSimulationEngine === "isaaclab") {
                selectedSimulationEngine = "mujoco";
                activateEngineScene(selectedSimulationEngine);
                updateEngineUi();
                applyConfiguration();
            }
            setStatus("GPU backend unavailable — connecting to Render…", "connecting");
            connectToSimulation(true, editorPreview, runEditedScene);
            return;
        }

        if (editorPreview && selectedSimulationEngine === "mujoco") {
            setStatus("Editor scene ready — drag assets in, then start simulation", "idle");
        } else if (statusText.textContent !== "Simulation finished") {
            setStatus(
                `Disconnected (${event.code}${event.reason ? `: ${event.reason}` : ""})`,
                "idle",
            );
        }
    };

    connection.onmessage = (event: MessageEvent) => {
        if (socket !== connection) return;
        if (typeof event.data === "string") {
            handleTextMessage(event.data);
            return;
        }

        if (event.data instanceof Blob) {
            displayFrame(event.data);
        }
    };
}

function handleTextMessage(message: string): void {
    try {
        const data = JSON.parse(message);

        if (data.type === "frame_metadata") {
            cellLabInspectionReady = selectedIsaacTask === "cell_lab_incubator" && data.grasp_controller_stage === "done";
            cellLabInspectionOpen = data.incubator_inspect === true;
            if ((selectedIsaacTask === "rack_insert" || selectedIsaacTask === "rack_vision" || selectedIsaacTask === "incubator" || isCellLabTask(selectedIsaacTask)) && data.mode === "reference_controller") {
                const phases: Record<string, string> = {
                    settle: "Waiting for the tube to settle", approach: "Approaching the upright tube",
                    grasp: "Aligning the fingertips", close: "Closing the gripper", lift: "Lifting and checking the grasp",
                    transfer: "Correcting tilt and moving above the rack", lower: "Carefully inserting into the hole",
                    release: "Releasing the seated tube", retreat: "Withdrawing the arm", done: "Tube placed · Reset to repeat",
                    failed: "Insertion stopped safely · Reset to retry",
                    open_door: "Opening the incubator door", rotate: "Turning the tube horizontally",
                    clearance: "Moving around the open doors to the pickup area",
                    preinsert: "Aligning with the lower shelf", insert: "Moving through the compartment opening",
                    withdraw: "Withdrawing the open gripper", park: "Clearing the door sweep", close_door: "Closing the incubator door",
                };
                if (selectedIsaacTask === "cell_lab") {
                    Object.assign(phases, {settle: "Preparing cube pickup", approach: "Approaching the cube",
                        done: "Cube lifted · Reset to repeat", failed: "Cube pickup stopped · Reset to retry"});
                }
                if (selectedIsaacTask === "incubator" || selectedIsaacTask === "cell_lab_incubator") {
                    phases.approach = "Approaching the cyan tube in the rack";
                    phases.lift = "Extracting vertically above the rack and neighbouring tubes";
                    phases.release = "Releasing the tube inside";
                    phases.done = "Tube inside · Door closed · Reset to repeat";
                }
                if (selectedIsaacTask === "cell_lab_incubator") {
                    phases.preinsert = "Aligning with the middle shelf";
                    phases.open_door = "Opening outer door, then glass door";
                    phases.close_door = "Closing glass door, then outer door";
                    phases.done = data.incubator_inspect === true
                        ? "Tube inside · Inspecting through the glass door"
                        : "Tube placed · Inspect below or Reset to repeat";
                }
                const perception = selectedIsaacTask === "rack_vision" ? `RGB-D · ${data.rack_perception ?? "Waiting for images"} · ` : "";
                interactionHint.textContent = `${perception}IK reference (not neural) · ${phases[String(data.grasp_controller_stage)] ?? "Preparing insertion"}`;
                interactionHint.dataset.reference = "1";
            } else if (interactionHint.dataset.reference) {
                delete interactionHint.dataset.reference;
                interactionHint.textContent = "Isaac Lab · selected policy playback";
            }
            if (typeof data.paused === "boolean") {
                if (pendingPauseState === data.paused) pendingPauseState = null;
                if (pendingPauseState === null && data.paused !== isPaused) {
                    isPaused = data.paused;
                    updatePlaybackButton();
                }
            }
            if (data.render_camera) renderCamera = data.render_camera;
            updateIncubatorControls();
            if (typeof data.incubator_door_angle === "number") {
                document.querySelector<HTMLElement>("#incubatorDoorValue")!.textContent = `Door: ${Math.round(data.incubator_door_angle)}°${data.paused ? " · paused" : ""}`;
            }
            if (data.camera && selectedSimulationEngine === "mujoco") previewCamera = data.camera;
            if (selectedSimulationEngine === "isaaclab" && (selectedIsaacTask === "vision" || selectedIsaacTask === "rack_vision") && Date.now() - lastVisionFrameRefresh > 250) {
                lastVisionFrameRefresh = Date.now();
                visionSensorImage.src = `${backendHttpUrl("/api/isaac/vision-frame")}?t=${lastVisionFrameRefresh}`;
            }
            if (Array.isArray(data.vision_estimated_position) && data.vision_estimated_position.length >= 3) {
                const [x, y, z] = data.vision_estimated_position.map((value: number) => Number(value).toFixed(3));
                visionPoseValue.textContent = `Estimated XYZ · ${x}, ${y}, ${z}`;
            }
            if (selectedIsaacTask === "rack_vision") {
                visionPoseValue.textContent = Array.isArray(data.rack_estimated_tube)
                    ? `Tube XYZ · ${data.rack_estimated_tube.map((value: number) => Number(value).toFixed(3)).join(", ")} · ${data.rack_perception ?? ""}`
                    : String(data.rack_perception ?? "Waiting for calibrated RGB-D frames…");
            }
            if (selectedSceneAsset >= 0) renderSceneGizmo();
            episodeValue.textContent = String(data.episode ?? "—");
            stepValue.textContent = String(data.step ?? "—");

            rewardValue.textContent =
                typeof data.reward === "number"
                    ? data.reward.toFixed(3)
                    : "—";

            timeValue.textContent =
                typeof data.simulation_time === "number"
                    ? `${data.simulation_time.toFixed(2)} s`
                    : "—";
            if (data.demo_recording === true && typeof data.demo_steps === "number") {
                demoMessage.textContent = `Recording · ${data.demo_steps} observation/action pairs captured`;
            }
            if (demoPlaybackActive && data.mode === "demo_playback") {
                const current = Number(data.demo_playback_step ?? 0);
                const total = Number(data.demo_playback_steps ?? 0);
                demoMessage.textContent = total > 0
                    ? `Playing demonstration · ${Math.min(current, total)} / ${total} steps`
                    : "Playing saved demonstration from its initial state…";
            } else if (demoPlaybackActive && data.mode !== "demo_playback") {
                demoPlaybackActive = false;
                demoMessage.textContent = "Demonstration playback finished.";
            }
        }

        if (data.type === "status") {
            if (data.status === "simulation_started") {
                setStatus("Simulation running", "connected");
            }

            if (data.status === "simulation_finished") {
                setStatus("Simulation finished", "idle");
                updatePlaybackButton();
            }
        }

        if (data.type === "error") {
            console.error("Simulation error:", data.message);
            setStatus(`Simulation error: ${data.message}`, "error");
        }
    } catch (error) {
        console.error("Could not parse server message:", error);
    }
}

function displayFrame(frameBlob: Blob): void {
    const nextImageUrl = URL.createObjectURL(frameBlob);

    simulationImage.onload = () => {
        if (currentImageUrl) {
            URL.revokeObjectURL(currentImageUrl);
        }

        currentImageUrl = nextImageUrl;
    };

    simulationImage.src = nextImageUrl;
    simulationImage.classList.add("visible");
    placeholder.classList.add("hidden");
}

startButton.addEventListener("click", handlePlaybackButton);
episodeResetButton.addEventListener("click", () => {
    const evaluationReset = policyEvaluationActive && Boolean(policyEvaluationDemoSelect.value) && Boolean(activePolicyCheckpoint);
    if (evaluationReset) {
        if (!restoreActivePolicyEvaluation(isPaused)) return;
        // Older already-running workers pause after restoring. Explicitly
        // resume when the simulation was running, without an intermediate
        // randomized reset frame.
        if (!isPaused) sendSimulationCommand({type: "set_paused", paused: false});
    } else if (!sendSimulationCommand({type: "reset_episode", ...(selectedSimulationEngine === "isaaclab" && selectedIsaacTask === "graspgen" ? {
        position_variation: Number((document.querySelector("#graspVariationPosition") as HTMLInputElement).value) / 100,
        yaw_variation: Number((document.querySelector("#graspVariationYaw") as HTMLInputElement).value),
    } : {})})) return;
    setStatus(evaluationReset ? "Restoring policy-test start…" : "Resetting robot and task object…", "connecting");
    window.setTimeout(() => setStatus(isPaused ? "Simulation reset and stopped" : "Simulation running", "connected"), 400);
});
sceneEditButton.addEventListener("click", returnToSceneEditor);
for (const [inputId, valueId, unit] of [["graspVariationPosition", "graspVariationPositionValue", "cm"], ["graspVariationYaw", "graspVariationYawValue", "°"]]) {
    const input = document.getElementById(inputId) as HTMLInputElement;
    input.addEventListener("input", () => { document.getElementById(valueId)!.textContent = `±${input.value}${unit}`; });
}
trainingButton.addEventListener("click", () => setTrainingOpen(trainingPanel.hasAttribute("hidden")));
demoModeButton.addEventListener("click", () => setDemoPanelOpen(demoPanel.hasAttribute("hidden")));
demoRecordButton.addEventListener("click", startDemoRecording);
demoStopButton.addEventListener("click", stopDemoRecording);
demoLibraryToggle.addEventListener("click", () => setDemoLibraryOpen(demoLibraryPanel.hasAttribute("hidden")));
demoPlayButton.addEventListener("click", () => {
    if (!selectedDemoId || !sendSimulationCommand({type: "demo_play", id: selectedDemoId})) return;
    demoPlaybackActive = true;
    demoMessage.textContent = "Playing saved demonstration from its initial state…";
});
policyEvaluationDemoSelect.addEventListener("change", () => {
    selectedDemoId = policyEvaluationDemoSelect.value;
    renderDemoLibrary();
});
policyEvaluationVariation.addEventListener("input", () => {
    policyEvaluationVariationValue.textContent = `±${Number(policyEvaluationVariation.value).toFixed(1)} cm`;
});
policyEvaluationLoadButton.addEventListener("click", () => setPolicyEvaluationActive(!policyEvaluationActive));
isaacDesktopButton.addEventListener("click", () => void openIsaacDesktop());
trainingCloseButton.addEventListener("click", () => setTrainingOpen(false));
trainingStartButton.addEventListener("click", () => void startTraining());
trainingDemosSelect.addEventListener("change", () => {
    trainingBcEpochs.disabled = trainingDemosSelect.selectedOptions.length === 0;
    trainingMessage.textContent = trainingDemosSelect.selectedOptions.length
            ? `${trainingDemosSelect.selectedOptions.length} demonstration(s) selected. PPO retains imitation guidance: exact demo starts first, then gradually increasing XY variation up to ±5 cm.`
        : "No demonstrations selected; training will use PPO from scratch or the chosen checkpoint.";
});
trainingStopButton.addEventListener("click", () => void stopTraining());
trainingCancelButton.addEventListener("click", () => void cancelTraining());
trainingRunSelect.addEventListener("change", () => {
    selectedTrainingRun = trainingRunSelect.value;
    void refreshTrainingRuns(selectedTrainingRun);
});
checkpointLoadButton.addEventListener("click", () => void loadPolicyCheckpoint());
checkpointMenuButton.addEventListener("click", () => setCheckpointMenuOpen(checkpointMenu.hasAttribute("hidden")));
simulationImage.addEventListener("click", handleSimulationClick);
simulationImage.addEventListener("pointerdown", beginCameraDrag);
simulationImage.addEventListener("mousedown", (event) => {
    if (event.button === 1) event.preventDefault();
});
simulationImage.addEventListener("pointermove", updateCameraDrag);
simulationImage.addEventListener("pointermove", updateSceneAssetHover);
simulationImage.addEventListener("pointerup", endCameraDrag);
simulationImage.addEventListener("pointercancel", endCameraDrag);
simulationImage.addEventListener("pointerleave", () => { sceneHoverIndicator.hidden = true; });
simulationImage.addEventListener("auxclick", (event) => {
    if (event.button === 1) event.preventDefault();
});
simulationImage.addEventListener("lostpointercapture", (event) => {
    activePointers.delete(event.pointerId);
    if (activePointers.size === 0) {
        cameraDrag = null;
        pinchDistance = null;
    }
});
simulationImage.addEventListener("dragstart", (event) => event.preventDefault());
simulationImage.addEventListener("contextmenu", (event) => {
    if (!editorPreviewActive || !pickSceneAsset(event)) {
        closeSceneContextMenu();
        return;
    }
    event.preventDefault();
    const bounds = simulationWindow.getBoundingClientRect();
    sceneContextMenu.hidden = false;
    const menuWidth = sceneContextMenu.offsetWidth;
    const menuHeight = sceneContextMenu.offsetHeight;
    sceneContextMenu.style.left = `${Math.max(8, Math.min(bounds.width - menuWidth - 8, event.clientX - bounds.left))}px`;
    sceneContextMenu.style.top = `${Math.max(8, Math.min(bounds.height - menuHeight - 8, event.clientY - bounds.top))}px`;
});
sceneDeleteAssetButton.addEventListener("click", removeSelectedSceneAsset);
document.querySelectorAll<HTMLElement>("[data-live-asset]").forEach((asset) => {
    asset.addEventListener("dragstart", (event) => {
        if (!event.dataTransfer) return;
        draggedSceneAsset = asset.dataset.liveAsset ?? "box";
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData("application/x-simulation-asset", draggedSceneAsset);
        event.dataTransfer.setData("application/x-mujoco-asset", draggedSceneAsset);
    });
    asset.addEventListener("dragend", () => {
        draggedSceneAsset = null;
        sceneDropPreview.hidden = true;
    });
});

function sceneImagePoint(event: DragEvent): {u: number; v: number; x: number; y: number} | null {
    const rect = simulationImage.getBoundingClientRect();
    const imageWidth = simulationImage.naturalWidth || rect.width;
    const imageHeight = simulationImage.naturalHeight || rect.height;
    if (!rect.width || !rect.height || !imageWidth || !imageHeight) return null;
    const scale = Math.min(rect.width / imageWidth, rect.height / imageHeight);
    const width = imageWidth * scale;
    const height = imageHeight * scale;
    const left = rect.left + (rect.width - width) / 2;
    const top = rect.top + (rect.height - height) / 2;
    const u = (event.clientX - left) / width;
    const v = (event.clientY - top) / height;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    const windowRect = simulationWindow.getBoundingClientRect();
    return {u, v, x: event.clientX - windowRect.left, y: event.clientY - windowRect.top};
}

function sceneWorldPosition(u: number, v: number, asset: string): number[] | null {
    if (!renderCamera || !simulationImage.naturalWidth || !simulationImage.naturalHeight) return null;
    const camera = renderCamera;
    const right = renderCameraRight(camera);
    const halfWidth = (simulationImage.naturalWidth / simulationImage.naturalHeight) * (camera.top - camera.bottom) / 2;
    const imageX = camera.center + (2 * u - 1) * halfWidth;
    const imageY = camera.bottom + (1 - v) * (camera.top - camera.bottom);
    const ray = camera.forward.map((value, index) => value * camera.near + right[index] * imageX + camera.up[index] * imageY);
    if (Math.abs(ray[2]) < 1e-6) return null;
    const z = asset === "kuka_allegro" ? 0.0 : asset === "hammer" ? 0.08 : 0.04;
    const distanceToTable = (z - camera.position[2]) / ray[2];
    if (distanceToTable <= 0) return null;
    const x = camera.position[0] + ray[0] * distanceToTable;
    const y = camera.position[1] + ray[1] * distanceToTable;
    if (selectedSimulationEngine === "isaaclab") {
        if (asset === "kuka_allegro") {
            if (x < -1 || x > 1.25 || Math.abs(y) > 1) return null;
        } else if (x < 0.02 || x > 0.98 || Math.abs(y) > 0.45) return null;
    } else if (Math.abs(x) > 1 || Math.abs(y) > 1) return null;
    return [Number(x.toFixed(3)), Number(y.toFixed(3)), z];
}

function updateSceneDropPreview(event: DragEvent): void {
    const asset = draggedSceneAsset;
    const point = sceneImagePoint(event);
    if (!asset || !point || !editorPreviewActive) {
        sceneDropPreview.hidden = true;
        return;
    }
    const position = sceneWorldPosition(point.u, point.v, asset);
    sceneDropPreview.hidden = false;
    sceneDropPreview.style.left = `${point.x}px`;
    sceneDropPreview.style.top = `${point.y}px`;
    sceneDropPreview.classList.toggle("invalid", !position);
    sceneDropShape.textContent = {box: "▣", sphere: "●", cylinder: "▯", hammer: "⚒", kuka_allegro: "K"}[asset] ?? "▣";
    sceneDropLabel.textContent = position
        ? `${asset} · x ${position[0]}, y ${position[1]} · release to place`
        : "Move over the table to place";
}

function dropSceneAsset(event: DragEvent): void {
    event.preventDefault();
    sceneDropPreview.hidden = true;
    const asset = event.dataTransfer?.getData("application/x-simulation-asset")
        || event.dataTransfer?.getData("application/x-mujoco-asset");
    const supportedAssets = selectedSimulationEngine === "isaaclab"
        ? ["box", "sphere", "cylinder", "kuka_allegro"]
        : ["box", "sphere", "cylinder", "hammer"];
    if (!asset || !supportedAssets.includes(asset) || !editorPreviewActive) return;
    const point = sceneImagePoint(event);
    const position = point && sceneWorldPosition(point.u, point.v, asset);
    if (!position) {
        setStatus("Choose a point on the table to place the asset", "idle");
        return;
    }
    const sceneAsset = addSceneAsset(asset, position);
    selectedSceneAsset = sceneAssets.length - 1;
    renderSceneGizmo();
    if (selectedSimulationEngine === "isaaclab") {
        sendSimulationCommand({
            type: "scene_spawn",
            id: sceneAsset.id,
            asset: sceneAsset.asset,
            position: sceneAsset.position,
            rotation: sceneAsset.rotation,
            scale: sceneAsset.scale,
            color: sceneAsset.color,
        });
        setStatus(`${asset} added to the live Isaac scene`, "connected");
        sceneMessage.textContent = `${asset} added with PhysX mass, gravity and collisions.`;
        return;
    }
    if (socket) {
        const previous = socket;
        socket = null;
        previous.close();
        window.setTimeout(() => connectToSimulation(false, true), 180);
    }
    setStatus(`${asset} added — updating GPU editor scene…`, "connecting");
    sceneMessage.textContent = `${asset} added to the scene. Save it in Experiment setup.`;
}
const simulationWindow = document.querySelector<HTMLElement>(".simulation-window")!;
sceneGizmo.querySelectorAll<HTMLButtonElement>("[data-gizmo-mode]").forEach((button) => button.addEventListener("click", () => {
    gizmoMode = button.dataset.gizmoMode === "rotate" ? "rotate" : "move";
    sceneGizmo.querySelectorAll("[data-gizmo-mode]").forEach((item) => item.classList.toggle("active", item === button));
}));
sceneGizmoAxes.addEventListener("pointerdown", (event) => {
    const target = (event.target as Element).closest<SVGGElement>("[data-axis]");
    if (!target || selectedSceneAsset < 0 || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const axis = Number(target.dataset.axis);
    const asset = sceneAssets[selectedSceneAsset];
    const center = projectScenePoint(asset.position);
    const endpoint = projectScenePoint(asset.position.map((value, i) => value + (i === axis ? 0.16 : 0)));
    if (!center || !endpoint) return;
    const length = Math.hypot(endpoint.x - center.x, endpoint.y - center.y) || 1;
    gizmoDrag = {pointerId: event.pointerId, axis, startX: event.clientX, startY: event.clientY, position: [...asset.position], rotation: [...asset.rotation], direction: [(endpoint.x - center.x) / length, (endpoint.y - center.y) / length]};
    sceneGizmoAxes.setPointerCapture(event.pointerId);
});
sceneGizmoAxes.addEventListener("pointermove", (event) => {
    if (!gizmoDrag || gizmoDrag.pointerId !== event.pointerId) return;
    event.preventDefault();
    const asset = sceneAssets[selectedSceneAsset];
    const deltaX = event.clientX - gizmoDrag.startX;
    const deltaY = event.clientY - gizmoDrag.startY;
    if (gizmoMode === "move") {
        const pixels = deltaX * gizmoDrag.direction[0] + deltaY * gizmoDrag.direction[1];
        asset.position[gizmoDrag.axis] = Number(Math.max(gizmoDrag.axis === 2 ? 0.01 : -1, Math.min(1, gizmoDrag.position[gizmoDrag.axis] + pixels * 0.16 / 64)).toFixed(3));
    } else {
        asset.rotation[gizmoDrag.axis] = Number((gizmoDrag.rotation[gizmoDrag.axis] + (deltaX - deltaY) * 0.8).toFixed(1));
    }
    renderSceneGizmo();
    sendSimulationCommand({type: "scene_transform", index: selectedSceneAsset, position: asset.position, rotation: asset.rotation});
});
function finishGizmoDrag(event: PointerEvent): void {
    if (!gizmoDrag || gizmoDrag.pointerId !== event.pointerId) return;
    gizmoDrag = null;
    renderSceneDraft();
}
sceneGizmoAxes.addEventListener("pointerup", finishGizmoDrag);
sceneGizmoAxes.addEventListener("pointercancel", finishGizmoDrag);
simulationWindow.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types.includes("application/x-simulation-asset") || event.dataTransfer?.types.includes("application/x-mujoco-asset")) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        updateSceneDropPreview(event);
    }
});
simulationWindow.addEventListener("dragleave", (event) => {
    if (!simulationWindow.contains(event.relatedTarget as Node | null)) sceneDropPreview.hidden = true;
});
simulationWindow.addEventListener("drop", dropSceneAsset);
simulationImage.addEventListener("wheel", zoomCamera, {passive: false});
function updateIncubatorControls(): void {
    document.querySelector<HTMLElement>("#cellLabControls")!.hidden = selectedSimulationEngine !== "isaaclab" || !isCellLabTask(selectedIsaacTask);
    const inspectButton = document.querySelector<HTMLButtonElement>("#cellLabInspectButton")!;
    inspectButton.hidden = selectedIsaacTask !== "cell_lab_incubator";
    inspectButton.disabled = !cellLabInspectionReady || isPaused || !socket || socket.readyState !== WebSocket.OPEN;
    inspectButton.textContent = cellLabInspectionOpen ? "Close outer door" : "Inspect incubator";
    const visible = selectedSimulationEngine === "isaaclab" && selectedIsaacTask === "rack_five";
    document.querySelector<HTMLElement>("#incubatorControls")!.hidden = !visible;
    for (const id of ["incubatorOpenButton", "incubatorCloseButton"]) {
        const button = document.querySelector<HTMLButtonElement>(`#${id}`)!;
        button.disabled = !visible || !socket || socket.readyState !== WebSocket.OPEN || isPaused;
        button.title = isPaused ? "Resume simulation to move the door" : "Move the physical hinge (not robot-controlled yet)";
    }
}
document.querySelector<HTMLButtonElement>("#incubatorOpenButton")!.addEventListener("click", () => sendSimulationCommand({type: "incubator_door", open: true}));
document.querySelector<HTMLButtonElement>("#incubatorCloseButton")!.addEventListener("click", () => sendSimulationCommand({type: "incubator_door", open: false}));
document.querySelector<HTMLButtonElement>("#cellLabOverviewButton")!.addEventListener("click", () => sendSimulationCommand({type: "camera_reset", view: "overview"}));
document.querySelector<HTMLButtonElement>("#cellLabWorkbenchButton")!.addEventListener("click", () => sendSimulationCommand({type: "camera_reset", view: "workbench"}));
document.querySelector<HTMLButtonElement>("#cellLabInspectButton")!.addEventListener("click", () => sendSimulationCommand({type: "incubator_inspect", open: !cellLabInspectionOpen}));
resetCameraButton.addEventListener("click", () => sendSimulationCommand({type: "camera_reset"}));
function fillIsaacTaskSelect(): void {
    isaacTaskSelect.replaceChildren(...isaacTasks().map((task) => new Option(task.name, task.id)));
    isaacTaskSelect.value = selectedIsaacTask;
}
/** Tasks appear here as soon as their file exists on the home PC. */
async function refreshIsaacTasks(): Promise<void> {
    if (document.visibilityState !== "visible") return;
    try {
        setIsaacTasks((await trainingRequest<{tasks: unknown}>("/tasks")).tasks);
    } catch { /* home PC off: the last known list stays */ }
}
fillIsaacTaskSelect();
onIsaacTasks(() => {
    fillIsaacTaskSelect();
    if (selectedSimulationEngine === "isaaclab") void syncIsaacTaskSelection();
});
void refreshIsaacTasks();
window.setInterval(() => void refreshIsaacTasks(), 30_000);
document.addEventListener("visibilitychange", () => void refreshIsaacTasks());
isaacTaskSelect.addEventListener("change", () => {
    const value = isaacTaskSelect.value;
    const task: IsaacTask = isIsaacTask(value) ? value : "state";
    if (task !== selectedIsaacTask) void selectIsaacTask(task);
});
simulationEngineSelect.addEventListener("change", () => {
    selectedSimulationEngine = simulationEngineSelect.value === "mujoco" ? "mujoco" : "isaaclab";
    captureEvent("simulation_engine_changed", {engine: selectedSimulationEngine});
    activateEngineScene(selectedSimulationEngine);
    resetSimulationForConfiguration();
    updateEngineUi();
    applyConfiguration();
    window.setTimeout(() => connectToSimulation(false, true), 180);
});
sceneAccountButton.addEventListener("click", () => {
    const opening = sceneAccountPanel.hasAttribute("hidden");
    setSceneAccountOpen(opening);
    if (opening) void loadUserList(false);
});
setupButton.addEventListener("click", () => { setSceneAccountOpen(false); openSetupPanel(); });
editConfigurationButton.addEventListener("click", () => { setSceneAccountOpen(false); openSetupPanel(); });
closeSetupButton.addEventListener("click", closeSetupPanel);
setupOverlay.addEventListener("click", closeSetupPanel);
resetSetupButton.addEventListener("click", resetConfiguration);
generateObjectButton.addEventListener("click", generateObject);
document.querySelectorAll<HTMLButtonElement>("[data-scene-asset]").forEach((button) => button.addEventListener("click", () => addSceneAsset(button.dataset.sceneAsset ?? "box")));
sceneExistingUserButton.addEventListener("click", () => {
    if (!sceneUserSelect.value) return;
    sceneUserInput.value = sceneUserSelect.value;
    void loadSceneList();
});
sceneUserButton.addEventListener("click", () => void loadSceneList());
sceneUserInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void loadSceneList();
});
sceneLoadButton.addEventListener("click", () => void loadScene());
sceneSelect.addEventListener("dblclick", () => void loadScene());
sceneSelect.addEventListener("change", () => {
    if (sceneSelect.value === "__new_scene__") {
        startNewScene();
        return;
    }
    sceneLoadButton.disabled = !sceneSelect.value;
    sceneDeleteButton.disabled = !sceneSelect.value || sceneSelect.value === "DAPG Relocate Start";
});
sceneDeleteButton.addEventListener("click", () => void deleteScene());
sceneSaveButton.addEventListener("click", () => void saveScene());
sceneNameInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void saveScene();
});
document.querySelectorAll<HTMLButtonElement>("[data-prompt]").forEach((button) => {
    button.addEventListener("click", () => {
        objectPrompt.value = button.dataset.prompt ?? "";
        objectPrompt.focus();
    });
});
robotPreset.addEventListener("change", () => {
    populateTask(taskIdFromPreset(robotPreset.value));
});
policyPreset.addEventListener("change", () => {
    const matchingTask = (Object.keys(taskCatalog) as TaskId[]).find(
        (taskId) => taskCatalog[taskId].policyPreset === policyPreset.value,
    );
    if (matchingTask) populateTask(matchingTask);
});

setupForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!validateConfiguration()) return;
    resetSimulationForConfiguration();
    applyConfiguration();
    closeSetupPanel();
});

const demoControlKeys = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "w", "a", "s", "d", "q", "e", "o", "i"]);
document.addEventListener("keydown", (event) => {
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (demoRecording && demoControlKeys.has(key) && !(event.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable='true'], .cm-editor")) {
        event.preventDefault();
        if (!demoKeys.has(key)) {
            demoKeys.add(key);
            sendDemoControl();
        }
        return;
    }
    if ((event.key === "Delete" || event.key === "Backspace") && selectedSceneAsset >= 0 && editorPreviewActive) {
        const target = event.target as HTMLElement | null;
        if (!target?.closest("input, textarea, select, button, [contenteditable='true'], .cm-editor")) {
            event.preventDefault();
            removeSelectedSceneAsset();
            return;
        }
    }
    if (event.key !== "Escape") return;
    if (!sceneContextMenu.hidden) {
        closeSceneContextMenu();
        return;
    }
    if (!aiAssistantPanel.hidden) setAssistantOpen(false);
    else if (!sceneAccountPanel.hidden) setSceneAccountOpen(false);
    else if (setupPanel.classList.contains("open")) closeSetupPanel();
    else if (workbench.classList.contains("editor-open")) setEditorOpen(false);
    else if (workbench.classList.contains("logs-open")) setLogsOpen(false);
});

document.addEventListener("keyup", (event) => {
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (!demoRecording || !demoControlKeys.has(key)) return;
    event.preventDefault();
    demoKeys.delete(key);
    sendDemoControl();
});

document.addEventListener("pointerdown", (event) => {
    const target = event.target as Node;
    if (!sceneContextMenu.hidden && !sceneContextMenu.contains(target)) closeSceneContextMenu();
    if (!checkpointMenu.hidden && !checkpointPicker.contains(target)) setCheckpointMenuOpen(false);
    if (!sceneAccountPanel.hidden && !sceneAccountPanel.contains(target) && !sceneAccountButton.contains(target)) {
        setSceneAccountOpen(false);
    }
});

window.addEventListener("beforeunload", () => {
    if (demoRecording) sendSimulationCommand({type: "demo_stop", user: sceneUserInput.value || "Guest", name: demoNameInput.value || "Demo"});
    socket?.close();

    if (currentImageUrl) {
        URL.revokeObjectURL(currentImageUrl);
    }
});

window.addEventListener("load", () => {
    void (async () => {
        await refreshPublishedBackendUrl();
        await refreshEditorLogs();
        await loadSceneList(false);
        await refreshCheckpoints();
        if (!simulationImage.classList.contains("visible") && !socket) connectToSimulation(false, true);
    })();
});
