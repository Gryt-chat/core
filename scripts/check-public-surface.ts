// Asserts the package exports everything the two apps import from it, and nothing more: an
// export dropping off because only one app still imports it is the drift becoming visible.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const REQUIRED = [
  // account
  "foreignKeyDay",
  "keyBookId",
  "retryLeftOut",
  "encodeImportBundle",
  "readImportBundle",
  "reencryptMine",
  "reencryptedId",
  // qr
  "qrArt",
  // reports
  "MESSAGE_MAX",
  "TITLE_MAX",
  "buildReport",
  "describeAttached",
  // links
  "LINK_PROVIDERS",
  "LINK_PROVIDER_LOGOS",
  "LOGO_VIEW_BOX",
  "describePreviewFailure",
  "extractUrls",
  "getAccentColor",
  "getCardSubtitle",
  "getLinkCardLayout",
  "getLinkProvider",
  "getProviderDetail",
  "getProviderLogo",
  "hostnameOf",
  // profile
  "NAME_POOL",
  "pickRandomName",
  // permissions
  "CUSTOM_VALUE",
  "EVERYONE_VALUE",
  "cellState",
  "describeRules",
  "indexRules",
  "nextCellState",
  "scopeChoiceFromValue",
  "scopeChoiceValue",
  "scopeOptions",
  "scopeSetPayload",
  "withCell",
  // servers
  "bindChallengeToServer",
  "challengeHostMatches",
  "evaluateServerProof",
  "normalizeHostForComparison",
  "inviteLink",
  "isPublicHost",
  "normalizeCode",
  "normalizeHost",
  "parseServerInput",
  // conversations
  "conversationTitle",
  "DM_THEME_KEYS",
  "DM_THEME_MAX_BYTES",
  "DM_THEME_MIN_CONTRAST",
  "DM_THEME_PATTERN_FADES",
  "DM_THEME_PATTERN_IDS",
  "DM_THEME_PATTERN_KEYS",
  "DM_THEME_PATTERN_RANGES",
  "DM_THEME_PRESETS",
  "DM_THEME_TOKENS",
  "contrastRatio",
  "dmThemeBackdrop",
  "dmThemeLook",
  "dmThemeOfPreset",
  "dmThemePatternAlpha",
  "dmThemePatternInk",
  "dmThemePreset",
  "dmThemeText",
  "dmThemeTokens",
  "parseDmTheme",
  // members
  "OFFLINE_GROUP_KEY",
  "UNGROUPED_GROUP_KEY",
  "groupMembersByRole",
  // webrtc
  "senderStreamId",
  // permissions (folders)
  "describeFolderRules",
  "folderFollowNote",
  "folderPhrase",
  // terms
  "agreementAt",
  "createTermsGate",
  "GUIDELINES_URL",
  "TERMS_STORAGE_KEY",
  "TERMS_URL",
  "TERMS_VERSION",
  // mls
  "createMlsDmDriver",
  "MlsDriverError",
  "mlsPinsFromPeerPins",
  "OWN_MEMBER_IDS_KEY",
  "OwnMemberIdChanged",
  "ownMemberIdFor",
  "noteAccountSignIn",
  "noteGuestClaim",
  "decodeMlsDmContent",
  "dmNotificationLine",
  "historyBatches",
  "importBatches",
  "acceptImport",
  "archivedChange",
  "MAX_HISTORY_BATCH_BYTES",
  "encodeMlsDmContent",
  "MLS_DM_CONTENT_VERSION",
  "readMlsDmContent",
  "applyMlsReaction",
  "mlsReactionAction",
  // import
  "isDiscordPackage",
  "linksExpireAt",
  "listDiscordDms",
  "readDiscordDm",
  "inflateRaw",
  "openZipBytes",
  "importId",
  "retryAfterMs",
  "runDiscordImport",
  // pairing
  "createApproverPairing",
  "createNewDevicePairing",
  "createPairingRelay",
  "PAIRING_APPROVAL_MS",
  "PairingRelayError",
  // linked history on the user's own server (GRYT-2055)
  "chooseHistoryServer",
  "HistoryStoreError",
  "historyStoreError",
  "openServerHistory",
  "serverHistoryStore",
];

// Types are erased at runtime, so they are checked against the .d.ts instead.
const REQUIRED_TYPES = [
  "Diagnostics",
  "KeyBookEntry",
  "LinkCardLayout",
  "LinkPreviewData",
  "LinkProvider",
  "Report",
  "ReportType",
  "CellState",
  "ChannelRule",
  "RuleEffect",
  "ScopeChoice",
  "ServerInput",
  "DirectConversation",
  "DmTheme",
  "DmThemeBackdrop",
  "DmThemeBackground",
  "DmThemeFill",
  "DmThemeLook",
  "DmThemeMode",
  "DmThemePattern",
  "DmThemePatternFade",
  "DmThemePreset",
  "DmThemeToken",
  "GroupableMember",
  "GroupableRole",
  "MemberGroup",
  "DmSealingMode",
  "MlsDmDriver",
  "MlsDmDriverOptions",
  "MlsDmEvents",
  "MlsDriverErrorCode",
  "MlsPins",
  "MlsStateStore",
  "MlsTransport",
  "MlsDmContent",
  "MlsReaction",
  "DiscordPackageDm",
  "DiscordPackageMessage",
  "PackageFiles",
  "ImportControl",
  "ImportDeps",
  "ImportFile",
  "ImportFileStore",
  "ImportProgress",
  "ApproverPairing",
  "ApproverState",
  "NewDevicePairing",
  "NewDeviceState",
  "PairingEndReason",
  "PairingOidc",
  "PairingStorage",
  "HistoryArchive",
  "HistoryNotedMessage",
  "HistoryProgress",
  "HistorySink",
];

const dist = resolve("dist/index.js");
const types = resolve("dist/index.d.ts");

let failed = false;

const mod = await import(`file://${dist}`).catch((err) => {
  console.error(`cannot import ${dist}: ${err.message}`);
  console.error("run `npm run build` first");
  process.exit(1);
});

const missing = REQUIRED.filter((name) => !(name in mod));
if (missing.length) {
  console.error(`missing runtime exports: ${missing.join(", ")}`);
  failed = true;
}

const declarations = await readFile(types, "utf8");
const missingTypes = REQUIRED_TYPES.filter(
  (name) => !new RegExp(`\\b${name}\\b`).test(declarations),
);
if (missingTypes.length) {
  console.error(`missing type exports: ${missingTypes.join(", ")}`);
  failed = true;
}

// A barrel that grew an export nobody listed is the same drift in reverse: it
// means something was added without deciding it was shared.
const extra = Object.keys(mod).filter((name) => !REQUIRED.includes(name));
if (extra.length) {
  console.error(`exported but not listed as required: ${extra.join(", ")}`);
  console.error("add it to REQUIRED here once both apps use it, or keep it internal");
  failed = true;
}

if (failed) process.exit(1);
console.log(
  `public surface: ok (${REQUIRED.length} values, ${REQUIRED_TYPES.length} types)`,
);
