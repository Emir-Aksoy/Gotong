/**
 * `@gotong/personal-butler` — a resident butler agent (OpenClaw / Hermes style).
 *
 * Builds on `@gotong/personal-memory` (frozen-block memory + turn capture) and
 * adds a bounded, governance-gated tool-loop: benign tools run inline, sensitive
 * ones park for a human (`SuspendTaskError` → `/me` inbox) before any side
 * effect. The framework still never decides — it routes, suspends, and resumes;
 * a person clears every dangerous action.
 *
 * Leaf package: no host / identity dependency. The classifier (real tiering) and
 * executor (real side effects) are INJECTED by the host, same discipline as the
 * `MemorySummarizer` in `@gotong/personal-memory`.
 */

export { ButlerError, type ButlerErrorCode } from './errors.js'

export {
  BUTLER_NEVER_RESUME_AT,
  BUTLER_GATE_STATE_V,
  butlerGateState,
  readButlerGateState,
  readButlerDecision,
  type ButlerApprovalContext,
  type ButlerGateState,
  type ButlerDecision,
} from './checkpoint.js'

export {
  GovernedActionToolset,
  type GovernedActionToolsetOptions,
  type GovernedToolSpec,
  type GovernedVerdict,
  type GovernedClassifier,
  type GovernedExecutor,
  type GovernedExecResult,
} from './governed-toolset.js'

export {
  PersonalButlerAgent,
  BUTLER_MAX_TOOL_ROUNDS,
  type PersonalButlerAgentOptions,
  type ButlerLongRunDriver,
  type LongRunSlotName,
  type LongRunSlotResolution,
} from './agent.js'

export {
  buildButlerClockLabel,
  buildButlerClockProbe,
  renderClockCard,
  type ButlerClockProbeOptions,
} from './butler-clock.js'

export {
  openTaskNotebook,
  createTaskNotebookToolset,
  composeContextProbes,
  readTaskNotesSnapshot,
  triageStalledTaskNotes,
  formatTaskNudgeMessage,
  TASK_NOTEBOOK_LIMITS,
  TASK_NUDGE_DEFAULTS,
  type TriageStalledInput,
  type TaskNudgeTriage,
  type TaskNotebook,
  type TaskNote,
  type TaskNoteStep,
  type OpenTaskNotebookOptions,
  type OpenTaskNoteInput,
  type UpdateTaskNoteInput,
  type ButlerContextProbe,
  type TaskNotebookLogger,
} from './task-notebook.js'

export {
  openKnowledgeLibrary,
  createKnowledgeLibraryToolset,
  validateKnowledgePath,
  KNOWLEDGE_LIBRARY_LIMITS,
  KNOWLEDGE_ARCHIVE_DIR,
  KNOWLEDGE_INDEX_FILE,
  type KnowledgeLibrary,
  type KnowledgeFileInfo,
  type KnowledgeListing,
  type OpenKnowledgeLibraryOptions,
  type KnowledgeLibraryLimits,
} from './knowledge-library.js'

// 记忆经济 M3d:货架满了自动归档最冷的几份。归档是 rename,不删 —— 字节那一面
// 只报不动(见模块顶注)。
export {
  selectForArchive,
  restingActiveCount,
  knowledgeCoolingReviewer,
  KNOWLEDGE_COOLING_RUNG,
  DEFAULT_PROTECT_RECENT_FILES,
  DEFAULT_MAX_ARCHIVE_PER_TICK,
  type KnowledgeCoolingSelection,
  type KnowledgeCoolingSkipped,
  type SelectForArchiveOptions,
  type KnowledgeCoolingReviewerOptions,
} from './knowledge-cooling.js'

export {
  ButlerSessionWindow,
  SESSION_IDLE_MS,
  SESSION_MAX_TURNS,
  SESSION_TURN_MAX_CHARS,
  SESSION_RECALL_HINT,
  buildButlerSessionHintProbe,
  type SessionRole,
  type SessionMessage,
  type ButlerSessionWindowOptions,
  type SessionWindowLogger,
} from './session-window.js'

export {
  knowledgeLibrarianReviewer,
  parseLibrarianPlan,
  isPromoted,
  META_PROMOTED_TO,
  LIBRARIAN_RECALL_WINDOW,
  DEFAULT_LIBRARIAN_TRIGGER_FACTS,
  DEFAULT_LIBRARIAN_MAX_BATCH,
  DEFAULT_LIBRARIAN_SYSTEM,
  type KnowledgeLibrarianOptions,
  type KnowledgeShelver,
  type LibrarianPlan,
  type LibrarianPromotion,
} from './knowledge-librarian.js'

export {
  classifyHandsAction,
  classifyHandsToolCall,
  handsGovernedClassifier,
  parseHandsToolCall,
  resolveWorkspacePath,
  inferNeedsNet,
  nodeHandsFsProbe,
  HANDS_LIMITS,
  HANDS_TOOL_NAMES,
  HANDS_FORBIDDEN_COMMANDS,
  HANDS_NET_COMMANDS,
  type HandsTier,
  type HandsToolName,
  type HandsAction,
  type HandsFileAction,
  type HandsFileKind,
  type HandsRunAction,
  type HandsPolicyCode,
  type HandsPolicyDecision,
  type HandsPolicyContext,
  type HandsFsProbe,
} from './hands-policy.js'

export {
  validatePanelConfig,
  PANEL_SCHEMA_VERSION,
  PANEL_COMPONENT_TYPES,
  PANEL_RESERVED_TYPES,
  PANEL_FIXED_SOURCES,
  PANEL_SOURCE_PREFIXES,
  PANEL_FIXED_ACTIONS,
  PANEL_ACTION_PREFIXES,
  PANEL_COMPONENT_CONTRACTS,
  PANEL_LIMITS,
  PANEL_ID_RE,
  PANEL_TAB_IDS,
  PANEL_RESERVED_TABS,
  PANEL_SCALES,
  DEFAULT_PANEL,
  panelContract,
  panelContractVerdict,
  PANEL_BASELINE_CLIENT_SCHEMA_VERSION,
  type PanelContract,
  type PanelContractVerdict,
  type PanelConfig,
  type PanelSection,
  type PanelComponent,
  type PanelComponentType,
  type PanelTabId,
  type PanelScale,
  type PanelValidationResult,
} from './panel-schema.js'

export {
  openLongRunDossierStore,
  cleanLongRunText,
  escapeXmlText,
  clipLongRunText,
  recordSegmentUsage,
  weighLongRunUsage,
  LONGRUN_TOKEN_WEIGHTS,
  checkLongRunBudget,
  decideSegmentVerdict,
  precheckLongRunWake,
  countSettledChildren,
  markChildResultsSeen,
  renderRelayPrompt,
  renderWindDownPrompt,
  longRunRelayState,
  readLongRunRelayState,
  readLongRunSegmentMarker,
  readLongRunChildMarker,
  LONGRUN_DOSSIER_V,
  LONGRUN_LIMITS,
  LONGRUN_TOOL_NAMES,
  LONGRUN_COMPACTOR_SYSTEM,
  renderCompactorInput,
  LONGRUN_TASK_ID_RE,
  clampStandbyCheckBackHours,
  // OBS-M2 观察者快照 —— 只读,不隔离不写盘,不走驱动器的串行链。
  readLongRunSnapshot,
  LONGRUN_RELAY_STATE_V,
  LONGRUN_SEGMENT_PAYLOAD_KEY,
  LONGRUN_CHILD_PAYLOAD_KEY,
  type LongRunDossier,
  type LongRunHandover,
  type LongRunStandby,
  type LongRunStatus,
  type LongRunPlanItem,
  type LongRunChildRow,
  type LongRunBudget,
  type LongRunJournalEntry,
  type LongRunDossierStore,
  type LongRunLoadResult,
  type LongRunSummary,
  type LongRunSnapshot,
  type LongRunSnapshotEntry,
  type ReadLongRunSnapshotOptions,
  type LongRunBudgetVerdict,
  type SegmentVerdict,
  type LongRunWakePrecheck,
  type OpenLongRunStoreOptions,
  type CreateLongRunInput,
  type LongRunLoggerDuck,
} from './longrun-dossier.js'

export {
  openObsidianProjector,
  renderTasksProjection,
  renderMemoryTierProjection,
  planMemoryProjections,
  buildKnowledgeLinkTable,
  linkifyKnowledgePaths,
  isSafeTierId,
  oneLine,
  TASKS_PROJECTION_FILE,
  MEMORY_PROJECTION_DIR,
  OBSIDIAN_PROJECTION_LIMITS,
  type ObsidianProjector,
  type OpenObsidianProjectorOptions,
  type MemoryProjectionPlan,
} from './obsidian-projection.js'

// 记忆经济 M2c:把跨店召回折成记忆单,骑 CARE-M4 的 contextProbe 易变尾巴。
// 召不到 / 出错 ⇒ null ⇒ 提示词逐字节不变,冻结块与人设不动。
export {
  buildMemorySheetProbe,
  MEMORY_SHEET_HEADER,
  DEFAULT_SHEET_K,
  type MemorySheetProbeOptions,
} from './memory-sheet-probe.js'

// 记忆经济 M2b 的真件:跨店记忆网(枚举 → 建网 → 一次跨店召回 → 记忆单)。
// 只读,不发新 id,零模型调用 —— 网里没有一个字节是孤本。
export {
  nodeId as memoryNodeId,
  parseNodeId as parseMemoryNodeId,
  enumerateMemoryNodes,
  buildMemoryNet,
  crossStoreRecall,
  renderNetSheet,
  MEMORY_STORES,
  NON_MEMORY_SALIENCE,
  DOSSIER_JOURNAL_TAIL,
  SEED_FLOOR,
  DEFAULT_SEED_K,
  DEFAULT_STORE_QUOTA,
  type MemoryStore,
  type MemorySpace,
  type MemoryNode,
  type MemoryNet,
  type CrossStoreRecallOptions,
} from './memory-net.js'

// 记忆经济 M1 的尺子(整合召回)。住 src 而不是 tests,理由与 personal-memory 的
// benchmark.ts 同:M2 的真件、将来的真档 runner 都要 import 它,而 tests/ 不进 dist。
export {
  openIntegrationSpace,
  enumerateNodes,
  resolveNode,
  scoreIntegration,
  formatIntegrationResult,
  memoryOnlyRecall,
  netRecall,
  nodeId,
  parseNodeId,
  INTEGRATION_STORES,
  type IntegrationStore,
  type IntegrationSpace,
  type IntegrationSpaceSeed,
  type OpenIntegrationSpaceOptions,
  type IntegrationNode,
  type IntegratedRecall,
  type IntegratedRecallFactory,
  type IntegrationCategory,
  type IntegrationCase,
  type IntegrationCaseScore,
  type IntegrationBenchResult,
  type NetRecallOptions,
} from './memory-integration-benchmark.js'
export { MemoryAccessToolset, type MemoryAccessOptions } from './memory-access.js'
export {
  enumerateLifeSearchNodes,
  rankLifeSearchNodes,
  LIFE_SEARCH_STORE,
  LIFE_SEARCH_HITS,
  LIFE_SEARCH_MAX_RECORDS_PER_STREAM,
  type LifeSearchNode,
} from './life-search.js'

// LIFE:预置生活档案(健康/心境/财务/事业/决策)。结构属模板、内容属阿同、规程属成员;
// 数由代码算,判断由模型做。磁盘上有 `life/registry.json` 才启用。
export {
  LIFE_TEMPLATE_VERSION,
  LIFE_DOMAIN_TEMPLATES,
  findLifeDomain,
  findLifeStream,
  allLifeStreamRefs,
  type LifeFieldSpec,
  type LifeStreamSpec,
  type LifeStatusMetric,
  type LifeStatusAgg,
  type LifeAlertRule,
  type LifeProtocol,
  type LifeDomainTemplate,
} from './life-templates.js'
export {
  localDate as lifeLocalDate,
  localHour as lifeLocalHour,
  localTime as lifeLocalTime,
  addDays as lifeAddDays,
  isoWeekLabel as lifeIsoWeekLabel,
  weekStart as lifeWeekStart,
  queryLifeRecords,
  resolveActive as resolveActiveLifeRecords,
  evaluateLifeAlerts,
  type LifeRecord,
  type LifeRecordSource,
  type LifeAlert,
  type LifeGoalMetric,
  type LifeQueryAgg,
  type LifeQueryResult,
} from './life-records.js'
export {
  openLifeArchive,
  LIFE_LIMITS,
  DEFAULT_LIFE_REGISTRY,
  EMPTY_DOSSIER,
  type LifeArchive,
  type LifeRegistry,
  type LifeDossier,
  type LifeState,
  type LifeDomainSnapshot,
  type OpenLifeArchiveOptions,
} from './life-store.js'
export {
  renderLifeCockpit,
  renderLifeDossierCard,
  renderLifeQueryResult,
  renderLifeRecordPage,
  renderLifeView,
  LIFE_COCKPIT_MARKER,
  LIFE_COCKPIT_MAX_BYTES,
  LIFE_DOSSIER_CARD_MAX_BYTES,
  type LifeCheckinState,
} from './life-render.js'
export {
  createLifeToolsets,
  lifeTurnText,
  LIFE_READ_BYTES,
  LIFE_READ_PAGE_BYTES,
  type LifeReadBudget,
  type LifeToolsetOptions,
  type LifeTaskLike,
} from './life-toolset.js'
// 记忆出口:成员定的「哪些来源可以给外部 agent 读」规则与判定(纯函数)。
export {
  EGRESS_POLICY_VERSION,
  EGRESS_NET_SOURCES,
  EGRESS_LIFE_PREFIX,
  egressSources,
  egressSourceLabel,
  egressPolicyOff,
  readEgressPolicy,
  checkEgressPolicyInput,
  egressVerdict,
  egressScope,
  scopeMemoryNet,
  scopeLifeNodes,
  scopeLifeDomains,
  scopeHasLife,
  egressMemoryEntryAllowed,
  type EgressPolicy,
  type EgressPolicyCheck,
  type EgressScope,
  type EgressVerdict,
} from './memory-egress.js'
