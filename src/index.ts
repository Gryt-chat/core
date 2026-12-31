/* What belongs here: it must compile with no DOM and no React Native, and both apps must
   otherwise need a copy. The barrel is flat and named, because the surface check reads it. */

export {
  buildReport,
  describeAttached,
  MESSAGE_MAX,
  TITLE_MAX,
  type Diagnostics,
  type Report,
  type ReportType,
} from "./reports/report.js";

export {
  getAccentColor,
  getLinkProvider,
  getProviderDetail,
  hostnameOf,
  LINK_PROVIDERS,
  type LinkProvider,
} from "./links/providers.js";

export {
  getProviderLogo,
  LINK_PROVIDER_LOGOS,
  LOGO_VIEW_BOX,
} from "./links/logos.js";

export {
  describePreviewFailure,
  extractUrls,
  getCardSubtitle,
  getLinkCardLayout,
  type LinkCardLayout,
  type LinkPreviewData,
} from "./links/preview.js";

export {
  conversationTitle,
  type DirectConversation,
} from "./conversations/title.js";

export {
  DM_THEME_KEYS,
  DM_THEME_MAX_BYTES,
  DM_THEME_MIN_CONTRAST,
  DM_THEME_PATTERN_FADES,
  DM_THEME_PATTERN_KEYS,
  DM_THEME_PATTERN_RANGES,
  DM_THEME_TOKENS,
  contrastRatio,
  dmThemeBackdrop,
  dmThemeLook,
  dmThemeOfPreset,
  dmThemePatternAlpha,
  dmThemePatternInk,
  dmThemePreset,
  dmThemeText,
  dmThemeTokens,
  parseDmTheme,
  type DmTheme,
  type DmThemeBackdrop,
  type DmThemeBackground,
  type DmThemeFill,
  type DmThemeLook,
  type DmThemeMode,
  type DmThemePattern,
  type DmThemePatternFade,
  type DmThemePreset,
  type DmThemeToken,
} from "./conversations/theme.js";
export { DM_THEME_PATTERN_IDS } from "./conversations/themePatterns.js";
export { DM_THEME_PRESETS } from "./conversations/themePresets.js";

export {
  inviteLink,
  isPublicHost,
  normalizeCode,
  normalizeHost,
  parseServerInput,
  type ServerInput,
} from "./servers/address.js";

export { bindChallengeToServer, type ChallengeBinding } from "./servers/joinBinding.js";
export { challengeHostMatches, normalizeHostForComparison } from "./servers/challengeHost.js";
export {
  evaluateServerProof,
  type ServerProofDecision,
  type ServerProofFailure,
  type ServerProofJwk,
} from "./servers/serverProof.js";

export { NAME_POOL, pickRandomName } from "./profile/randomName.js";

export {
  cellState,
  CUSTOM_VALUE,
  describeRules,
  EVERYONE_VALUE,
  indexRules,
  nextCellState,
  scopeChoiceFromValue,
  scopeChoiceValue,
  scopeOptions,
  scopeSetPayload,
  withCell,
  type CellState,
  type ChannelRule,
  type RuleEffect,
  type ScopeChoice,
} from "./permissions/channelRules.js";

export {
  groupMembersByRole,
  OFFLINE_GROUP_KEY,
  UNGROUPED_GROUP_KEY,
  type GroupableMember,
  type GroupableRole,
  type MemberGroup,
} from "./members/groups.js";

export { senderStreamId } from "./webrtc/senderStreamId.js";
export {
  describeFolderRules,
  folderFollowNote,
  folderPhrase,
} from "./permissions/folderRules.js";

export {
  agreementAt,
  createTermsGate,
  GUIDELINES_URL,
  TERMS_STORAGE_KEY,
  TERMS_URL,
  TERMS_VERSION,
} from "./terms/termsAgreement.js";

export { createMlsDmDriver, MlsDriverError, type MlsDriverErrorCode } from "./mls/dmDriver.js";
export { mlsPinsFromPeerPins } from "./mls/pins.js";
export { noteAccountSignIn, noteGuestClaim, OWN_MEMBER_IDS_KEY, type OwnMemberId, OwnMemberIdChanged, ownMemberIdFor, type OwnMemberIdStore } from "./mls/ownMemberId.js";
export { reencryptedId, reencryptMine, type ReencryptCandidate, type ReencryptDeps } from "./mls/reencrypt.js";
export {
  decodeMlsDmContent,
  dmNotificationLine,
  encodeImportBundle,
  readImportBundle,
  encodeMlsDmContent,
  acceptImport,
  archivedChange,
  historyBatches,
  importBatches,
  MAX_HISTORY_BATCH_BYTES,
  MLS_DM_CONTENT_VERSION,
  type MlsDmContent,
  type MlsHistoryEntry,
  type MlsHistoryReaction,
  type MlsImportEntry,
  readMlsDmContent,
} from "./mls/content.js";
export { applyMlsReaction, mlsReactionAction, type MlsReaction } from "./mls/reactions.js";
export {
  type DiscordPackageDm,
  type DiscordPackageMessage,
  isDiscordPackage,
  linksExpireAt,
  listDiscordDms,
  type PackageFiles,
  readDiscordDm,
} from "./import/discordPackage.js";
export { inflateRaw, openZipBytes } from "./import/unzip.js";
export {
  type ImportControl,
  type ImportDeps,
  type ImportFile,
  type ImportFileStore,
  importId,
  type ImportProgress,
  retryAfterMs,
  retryLeftOut,
  runDiscordImport,
  type ImportLeftOut,
} from "./import/discordImportJob.js";
export type {
  DmSealingMode,
  MlsAddOwnDeviceOptions,
  MlsClaimedKeyPackage,
  MlsDecryptedMessage,
  MlsDeviceRecord,
  MlsDeviceRef,
  MlsDmDriver,
  MlsDmDriverOptions,
  MlsDmEvents,
  MlsGroupPosition,
  MlsGroupRecord,
  MlsGroupView,
  MlsKeyPackageRecord,
  MlsListedDevice,
  MlsLogEntry,
  MlsDmDiagnostics,
  MlsOwnDevice,
  MlsOwnDeviceAdd,
  MlsPins,
  MlsRefusal,
  MlsReply,
  MlsServerCapability,
  MlsStateStore,
  MlsTransport,
  MlsWelcomeDelivery,
} from "./mls/interfaces.js";

export {
  createApproverPairing,
  type ApproverOptions,
  type ApproverPairing,
  type ApproverState,
} from "./pairing/approver.js";
export {
  createNewDevicePairing,
  PAIRING_APPROVAL_MS,
  type NewDeviceOptions,
  type NewDevicePairing,
  type NewDeviceState,
} from "./pairing/newDevice.js";
export { createPairingRelay, PairingRelayError, type PairingRelay } from "./pairing/relayClient.js";
export {
  chooseHistoryServer,
  historyStoreError,
  openServerHistory,
  serverHistoryStore,
  type HistoryFetch,
  type ServerAccess,
} from "./pairing/serverHistory.js";
export {
  HistoryStoreError,
  type HistoryChunkStore,
  type HistoryStoreChooser,
  type HistoryStoreOpener,
} from "./pairing/historyStore.js";
export type {
  DeviceAuthorization,
  DeviceTokenPoll,
  HistoryArchive,
  HistoryConversation,
  HistoryCursor,
  HistoryNotedMessage,
  HistoryProgress,
  HistorySink,
  OwnDeviceAdder,
  PairedServerDevice,
  PairingClock,
  PairingDeviceInfo,
  PairingEndReason,
  PairingFetch,
  PairingOidc,
  PairingStorage,
  PairingTokens,
} from "./pairing/interfaces.js";

export { qrArt, type QrArt } from "./qr/qrArt.js";
export { foreignKeyDay, keyBookId, type KeyBookEntry } from "./account/keyBook.js";
