import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { completes } from '@geekgeekrun/utils/gpt-request.mjs'
import {
  getDefaultGreeting,
  getEnabledLlmConfig,
  getGreetingRules,
  getResumeImagePath,
} from './config.mjs'
import { limitResumeMarkdown, summarizeCandidateProfile } from './candidate-profile.mjs'
import { extractSensitiveFragments, redactSensitiveFragments } from './sensitive-text.mjs'
import { getRuntimeContext } from './runtime-context.mjs'

export const CAPABILITY_PROFILE_SCHEMA_VERSION = 'candidate-capability-profile.v1'
export const CAPABILITY_PROFILE_PROMPT_VERSION = 'candidate-capability-profile.prompt.v1'

const cacheFileName = 'candidate-capability-profile.json'
const listLimit = 12
const summaryListLimit = 8
const summaryTextLimit = 320
const cacheKeys = new Set(['schemaVersion', 'promptVersion', 'generatedAt', 'sourceFingerprints', 'sourceSummary', 'profile'])
const profileKeys = new Set(['demonstratedAbilities', 'supportingEvidenceSummaries', 'targetRoleDirection', 'transferableStrengths', 'gaps', 'framingBoundaries'])
const abilityKeys = new Set(['ability', 'evidenceSummary'])
const fingerprintKeys = new Set(['resumeDerivedInput', 'targetRoleIntent', 'userRequirements', 'greetingRules', 'candidateTarget'])
const sourceSummaryKeys = new Set([
  'resumeAvailable', 'expectedJob', 'workYearDesc', 'recallKeywordCount', 'intentSignalCount',
  'resumeSignalCount', 'greetingRuleCount', 'titleRegexConfigured', 'typeRegexConfigured',
  'descRegexConfigured', 'userRequirementFingerprint',
])

export function getCapabilityProfileCachePath ({
  storageDir,
  cacheFilePath,
} = {}) {
  if (cacheFilePath) return path.resolve(String(cacheFilePath))
  const resolvedStorageDir = storageDir === undefined
    ? getRuntimeContext().dataRoot
    : storageDir
  return path.join(resolvedStorageDir, cacheFileName)
}

export function getCapabilityProfileLegacyCachePath ({
  storageDir,
  cacheFilePath,
  legacyStorageDir,
  legacyCacheFilePath,
} = {}) {
  if (legacyCacheFilePath) return path.resolve(String(legacyCacheFilePath))
  if (storageDir !== undefined && legacyStorageDir === undefined) return ''
  if (cacheFilePath && legacyStorageDir === undefined) return ''

  const resolvedLegacyStorageDir = legacyStorageDir === undefined
    ? getRuntimeContext().legacyStorageRoot
    : legacyStorageDir
  if (!resolvedLegacyStorageDir) return ''

  const legacyPath = path.join(resolvedLegacyStorageDir, cacheFileName)
  const primaryPath = getCapabilityProfileCachePath({ storageDir, cacheFilePath })
  return path.resolve(legacyPath) === path.resolve(primaryPath) ? '' : legacyPath
}

export function readCapabilityProfileCache (options = {}) {
  const cachePath = getCapabilityProfileCachePath(options)
  if (!fs.existsSync(cachePath)) return null
  try {
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'))
  } catch {
    return null
  }
}

export function inspectCapabilityProfileCache ({
  bossConfig = {},
  candidateProfile = null,
  storageDir,
  cacheFilePath,
  legacyStorageDir,
  legacyCacheFilePath,
  schemaVersion = CAPABILITY_PROFILE_SCHEMA_VERSION,
  promptVersion = CAPABILITY_PROFILE_PROMPT_VERSION,
} = {}) {
  const resolvedCachePath = getCapabilityProfileCachePath({ storageDir, cacheFilePath })
  const primaryRead = readCapabilityProfileCacheFile(resolvedCachePath)
  const resolvedLegacyCachePath = getCapabilityProfileLegacyCachePath({
    storageDir,
    cacheFilePath,
    legacyStorageDir,
    legacyCacheFilePath,
  })
  const legacyRead = !primaryRead.exists && resolvedLegacyCachePath
    ? readCapabilityProfileCacheFile(resolvedLegacyCachePath)
    : { exists: false, cache: null, invalid: false }
  const source = primaryRead.exists
    ? 'data'
    : legacyRead.exists
      ? 'legacy-storage'
      : null
  const sourceCacheFilePath = source === 'data'
    ? resolvedCachePath
    : source === 'legacy-storage'
      ? resolvedLegacyCachePath
      : null
  const cache = source === 'data' ? primaryRead.cache : legacyRead.cache
  const currentSourceFingerprints = buildSourceFingerprints({ bossConfig, candidateProfile })
  const currentMetadata = {
    schemaVersion,
    promptVersion,
    sourceFingerprints: currentSourceFingerprints,
  }

  if (!cache) {
    const reasons = primaryRead.exists && primaryRead.invalid
      ? ['cache_invalid']
      : legacyRead.exists && legacyRead.invalid
        ? ['legacy_cache_invalid']
        : ['cache_missing']
    return {
      exists: false,
      fresh: false,
      reasons,
      cacheFilePath: resolvedCachePath,
      source,
      sourceCacheFilePath,
      currentMetadata,
      metadata: null,
      summary: null,
      migration: buildMigrationStatus({
        source,
        sourceCacheFilePath,
        targetPath: resolvedCachePath,
        fresh: false,
        valid: false,
        validationReason: primaryRead.exists && primaryRead.invalid
          ? 'CACHE_INVALID'
          : legacyRead.exists && legacyRead.invalid
            ? 'CACHE_INVALID'
            : null,
      }),
    }
  }

  const validation = validateCapabilityProfileCache(cache, { bossConfig, candidateProfile })
  const reasons = [
    ...validation.reasons,
    ...getStaleReasons({
      cache,
      currentSourceFingerprints,
      schemaVersion,
      promptVersion,
    }),
  ]
  const fresh = validation.valid && reasons.length === 0
  const summary = validation.valid ? summarizeCapabilityProfileCache(cache) : null

  return {
    exists: validation.valid,
    fresh,
    reasons,
    cacheFilePath: resolvedCachePath,
    source,
    sourceCacheFilePath,
    currentMetadata,
    metadata: summarizeCacheMetadata(cache),
    summary,
    migration: buildMigrationStatus({
      source,
      sourceCacheFilePath,
      targetPath: resolvedCachePath,
      fresh,
      valid: validation.valid,
      validationReason: validation.reasonCode,
    }),
  }
}

function readCapabilityProfileCacheFile (cachePath) {
  if (!cachePath || !fs.existsSync(cachePath)) {
    return { exists: false, cache: null, invalid: false }
  }
  try {
    const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
    return {
      exists: true,
      cache: isRecord(cache) ? cache : null,
      invalid: !isRecord(cache),
    }
  } catch {
    return { exists: true, cache: null, invalid: true }
  }
}

export function migrateCapabilityProfileCache ({
  bossConfig = {},
  candidateProfile = null,
  storageDir,
  cacheFilePath,
  legacyStorageDir,
  legacyCacheFilePath,
  schemaVersion = CAPABILITY_PROFILE_SCHEMA_VERSION,
  promptVersion = CAPABILITY_PROFILE_PROMPT_VERSION,
  confirm = false,
} = {}) {
  const status = inspectCapabilityProfileCache({
    bossConfig,
    candidateProfile,
    storageDir,
    cacheFilePath,
    legacyStorageDir,
    legacyCacheFilePath,
    schemaVersion,
    promptVersion,
  })
  const baseResult = {
    cacheFilePath: status.cacheFilePath,
    sourceCacheFilePath: status.sourceCacheFilePath,
    status,
    migrated: false,
    dryRun: !confirm,
    wouldMigrate: false,
  }

  if (status.source === 'data') {
    return {
      ok: true,
      ...baseResult,
      reasonCode: 'PRIMARY_DATA_PRESENT',
    }
  }

  if (status.source !== 'legacy-storage') {
    return {
      ok: true,
      ...baseResult,
      reasonCode: status.migration.reasonCode,
    }
  }

  if (!status.fresh || !status.migration.available) {
    return {
      ok: false,
      ...baseResult,
      reasonCode: status.migration.reasonCode,
    }
  }

  const cache = readCapabilityProfileCache({ cacheFilePath: status.sourceCacheFilePath })
  const validation = validateCapabilityProfileCache(cache, { bossConfig, candidateProfile })
  if (!validation.valid) {
    return {
      ok: false,
      ...baseResult,
      reasonCode: migrationValidationReason(validation.reasonCode),
    }
  }

  baseResult.wouldMigrate = true
  if (!confirm) {
    return {
      ok: true,
      ...baseResult,
      reasonCode: 'MIGRATION_CONFIRMATION_REQUIRED',
    }
  }

  if (fs.existsSync(status.cacheFilePath)) {
    return {
      ok: true,
      ...baseResult,
      dryRun: false,
      reasonCode: 'PRIMARY_DATA_PRESENT',
    }
  }

  try {
    writeJsonAtomically(status.cacheFilePath, cache)
  } catch (err) {
    return {
      ok: false,
      ...baseResult,
      dryRun: false,
      error: err?.message ?? String(err),
      reasonCode: 'CAPABILITY_PROFILE_MIGRATION_FAILED',
    }
  }

  const migratedStatus = inspectCapabilityProfileCache({
    bossConfig,
    candidateProfile,
    storageDir,
    cacheFilePath,
    legacyStorageDir,
    legacyCacheFilePath,
    schemaVersion,
    promptVersion,
  })
  return {
    ok: migratedStatus.source === 'data' && migratedStatus.fresh,
    ...baseResult,
    dryRun: false,
    migrated: migratedStatus.source === 'data' && migratedStatus.fresh,
    status: migratedStatus,
    reasonCode: migratedStatus.source === 'data' && migratedStatus.fresh
      ? null
      : 'CAPABILITY_PROFILE_MIGRATION_FAILED',
  }
}

/*
 * Keep cache validation in the inspection seam.  Doctor, snapshot, refresh,
 * and migration all consume this state so a file cannot be advertised as
 * usable by one command and rejected by another.
 */
function validateCapabilityProfileCache (cache, { bossConfig = {}, candidateProfile = null } = {}) {
  const shapeErrors = validatePersistedProfileShape(cache)
  if (shapeErrors.length) {
    return {
      valid: false,
      reasons: ['cache_schema_invalid'],
      reasonCode: 'CACHE_SCHEMA_INVALID',
    }
  }

  const sensitiveLeak = findSensitiveLeak(cache, { bossConfig, candidateProfile })
  if (sensitiveLeak) {
    return {
      valid: false,
      reasons: ['cache_sensitive_output'],
      reasonCode: 'CACHE_SENSITIVE_OUTPUT',
    }
  }

  return { valid: true, reasons: [], reasonCode: null }
}

function validatePersistedProfileShape (cache) {
  const errors = []
  if (!isRecord(cache)) return ['cache']
  for (const key of Object.keys(cache)) if (!cacheKeys.has(key)) errors.push(`cache.${key}`)
  if (typeof cache.schemaVersion !== 'string' || !cache.schemaVersion.trim()) errors.push('schemaVersion')
  if (typeof cache.promptVersion !== 'string' || !cache.promptVersion.trim()) errors.push('promptVersion')
  if (cache.generatedAt !== undefined && typeof cache.generatedAt !== 'string') errors.push('generatedAt')
  if (!isRecord(cache.sourceFingerprints)) errors.push('sourceFingerprints')
  else {
    for (const key of Object.keys(cache.sourceFingerprints)) if (!fingerprintKeys.has(key)) errors.push(`sourceFingerprints.${key}`)
    for (const key of fingerprintKeys) {
      if (!boundedText(cache.sourceFingerprints[key], 128)) {
        errors.push(`sourceFingerprints.${key}`)
      }
    }
  }
  if (!isRecord(cache.sourceSummary)) errors.push('sourceSummary')
  else {
    for (const key of Object.keys(cache.sourceSummary)) if (!sourceSummaryKeys.has(key)) errors.push(`sourceSummary.${key}`)
    if (typeof cache.sourceSummary.resumeAvailable !== 'boolean') errors.push('sourceSummary.resumeAvailable')
    for (const key of ['expectedJob', 'workYearDesc']) {
      if (typeof cache.sourceSummary[key] !== 'string' || cache.sourceSummary[key].length > (key === 'expectedJob' ? 120 : 80)) {
        errors.push(`sourceSummary.${key}`)
      }
    }
    for (const key of ['recallKeywordCount', 'intentSignalCount', 'resumeSignalCount', 'greetingRuleCount']) {
      if (!Number.isInteger(cache.sourceSummary[key]) || cache.sourceSummary[key] < 0) errors.push(`sourceSummary.${key}`)
    }
    for (const key of ['titleRegexConfigured', 'typeRegexConfigured', 'descRegexConfigured']) {
      if (typeof cache.sourceSummary[key] !== 'boolean') errors.push(`sourceSummary.${key}`)
    }
    if (!/^[a-f0-9]{64}$/.test(cache.sourceSummary.userRequirementFingerprint ?? '')) {
      errors.push('sourceSummary.userRequirementFingerprint')
    }
  }
  if (!isRecord(cache.profile)) {
    errors.push('profile')
    return errors
  }
  for (const key of Object.keys(cache.profile)) if (!profileKeys.has(key)) errors.push(`profile.${key}`)

  if (!Array.isArray(cache.profile.demonstratedAbilities) || !cache.profile.demonstratedAbilities.length) {
    errors.push('profile.demonstratedAbilities')
  } else if (cache.profile.demonstratedAbilities.some(item =>
    !isRecord(item) || Object.keys(item).some(key => !abilityKeys.has(key)) ||
    !boundedText(item.ability, 160) || !boundedText(item.evidenceSummary, summaryTextLimit)
  )) {
    errors.push('profile.demonstratedAbilities.items')
  }
  for (const field of ['supportingEvidenceSummaries', 'transferableStrengths', 'gaps', 'framingBoundaries']) {
    if (!Array.isArray(cache.profile[field]) || !cache.profile[field].length) {
      errors.push(`profile.${field}`)
    } else if (cache.profile[field].some(item => !boundedText(item, summaryTextLimit))) {
      errors.push(`profile.${field}.items`)
    }
  }
  if (!boundedText(cache.profile.targetRoleDirection, summaryTextLimit)) errors.push('profile.targetRoleDirection')
  return errors
}

function boundedText (value, maxLength) {
  return hasText(value) && value.length <= maxLength
}

function hasText (value) {
  return typeof value === 'string' && Boolean(value.trim())
}

function migrationValidationReason (reasonCode) {
  switch (reasonCode) {
    case 'CACHE_SCHEMA_INVALID':
      return 'LEGACY_CACHE_SCHEMA_INVALID'
    case 'CACHE_SENSITIVE_OUTPUT':
      return 'LEGACY_CACHE_SENSITIVE_OUTPUT'
    default:
      return 'LEGACY_CACHE_INVALID'
  }
}

function buildMigrationStatus ({
  source,
  sourceCacheFilePath,
  targetPath,
  fresh,
  valid,
  validationReason,
}) {
  const legacy = source === 'legacy-storage'
  return {
    available: legacy && valid && fresh,
    sourcePath: legacy ? sourceCacheFilePath : null,
    targetPath,
    reasonCode: legacy
      ? !valid
        ? migrationValidationReason(validationReason)
        : fresh
          ? 'LEGACY_DATA_AVAILABLE'
          : 'LEGACY_CACHE_NOT_FRESH'
      : source === 'data'
        ? 'PRIMARY_DATA_PRESENT'
        : 'LEGACY_DATA_NOT_FOUND',
  }
}

export async function buildOrRefreshCapabilityProfile ({
  bossConfig = {},
  candidateProfile = null,
  llmConfig = [],
  forceRefresh = false,
  storageDir,
  cacheFilePath,
  legacyStorageDir,
  legacyCacheFilePath,
  schemaVersion = CAPABILITY_PROFILE_SCHEMA_VERSION,
  promptVersion = CAPABILITY_PROFILE_PROMPT_VERSION,
  generateProfile = generateCapabilityProfileWithLlm,
  now = () => new Date(),
} = {}) {
  const resolvedCachePath = getCapabilityProfileCachePath({ storageDir, cacheFilePath })
  const status = inspectCapabilityProfileCache({
    bossConfig,
    candidateProfile,
    storageDir,
    cacheFilePath,
    legacyStorageDir,
    legacyCacheFilePath,
    schemaVersion,
    promptVersion,
  })

  if (status.exists && status.fresh && !forceRefresh) {
    return {
      ok: true,
      refreshed: false,
      cacheFilePath: resolvedCachePath,
      status,
      summary: status.summary,
    }
  }

  if (!getEnabledLlmConfig(llmConfig)) {
    return {
      ok: false,
      refreshed: false,
      cacheFilePath: resolvedCachePath,
      status,
      error: {
        code: 'CAPABILITY_PROFILE_LLM_UNAVAILABLE',
        message: 'No enabled LLM config is available for Candidate Capability Profile generation.',
      },
    }
  }

  let generated
  try {
    generated = await generateProfile({
      bossConfig,
      candidateProfile,
      llmConfig,
      schemaVersion,
      promptVersion,
    })
  } catch (err) {
    return capabilityProfileFailure({
      code: 'CAPABILITY_PROFILE_GENERATION_FAILED',
      message: err?.message ?? String(err),
      cacheFilePath: resolvedCachePath,
      status,
    })
  }

  if (generated?.ok === false) {
    return capabilityProfileFailure({
      code: generated.error?.code ?? 'CAPABILITY_PROFILE_GENERATION_FAILED',
      message: generated.error?.message ?? 'Candidate Capability Profile generation failed.',
      cacheFilePath: resolvedCachePath,
      status,
    })
  }

  const profile = normalizeGeneratedCapabilityProfile(generated)
  const validationErrors = validateCapabilityProfile(profile)
  if (validationErrors.length) {
    return capabilityProfileFailure({
      code: 'CAPABILITY_PROFILE_INVALID_OUTPUT',
      message: `Generated Candidate Capability Profile is incomplete: ${validationErrors.join(', ')}`,
      cacheFilePath: resolvedCachePath,
      status,
    })
  }

  const cache = {
    schemaVersion,
    promptVersion,
    generatedAt: now().toISOString(),
    sourceFingerprints: buildSourceFingerprints({ bossConfig, candidateProfile }),
    sourceSummary: buildSourceSummary({ bossConfig, candidateProfile }),
    profile,
  }

  const sensitiveLeak = findSensitiveLeak(cache, { bossConfig, candidateProfile })
  if (sensitiveLeak) {
    return capabilityProfileFailure({
      code: 'CAPABILITY_PROFILE_SENSITIVE_OUTPUT',
      message: `Generated Candidate Capability Profile contained sensitive source material: ${sensitiveLeak.kind}`,
      cacheFilePath: resolvedCachePath,
      status,
    })
  }

  fs.mkdirSync(path.dirname(resolvedCachePath), { recursive: true })
  fs.writeFileSync(resolvedCachePath, `${JSON.stringify(cache, null, 2)}\n`, 'utf8')

  const refreshedStatus = inspectCapabilityProfileCache({
    bossConfig,
    candidateProfile,
    storageDir,
    cacheFilePath,
    legacyStorageDir,
    legacyCacheFilePath,
    schemaVersion,
    promptVersion,
  })

  return {
    ok: true,
    refreshed: true,
    cacheFilePath: resolvedCachePath,
    status: refreshedStatus,
    summary: refreshedStatus.summary,
  }
}

export async function generateCapabilityProfileWithLlm ({
  bossConfig = {},
  candidateProfile = null,
  llmConfig = [],
} = {}) {
  const config = getEnabledLlmConfig(llmConfig)
  if (!config) {
    return {
      ok: false,
      error: {
        code: 'CAPABILITY_PROFILE_LLM_UNAVAILABLE',
        message: 'No enabled LLM config is available for Candidate Capability Profile generation.',
      },
    }
  }

  const completion = await completes({
    baseURL: config.providerCompleteApiUrl ?? config.baseURL,
    apiKey: config.providerApiSecret ?? config.apiKey,
    model: config.model,
    max_tokens: 1800,
    temperature: 0.1,
    response_format: { type: 'json_object' },
  }, [
    {
      role: 'system',
      content: [
        'Generate a non-sensitive, auditable Candidate Capability Profile.',
        'Use the resume and candidate configuration only as transient input.',
        'Return strict JSON with keys: demonstratedAbilities, supportingEvidenceSummaries, targetRoleDirection, transferableStrengths, gaps, framingBoundaries.',
        'demonstratedAbilities must be an array of objects with keys ability and evidenceSummary.',
        'Use Evidence-Based Framing: emphasize demonstrated or plausibly transferable strengths, but do not invent credentials, employers, tenure, certifications, outcomes, availability, salary, or identity details.',
        'Do not include full resume text, contact information, local filesystem paths, resume image paths, cookies, local storage, API keys, full greeting text, or other sensitive originals.',
        'Summarize evidence in your own words. Keep every string concise and audit-safe.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({
        candidateProfile: summarizeCandidateProfile(candidateProfile),
        resumeMarkdown: limitResumeMarkdown(candidateProfile),
        targetRoleIntent: {
          expectedJob: candidateProfile?.expectedJob ?? '',
          titleRegex: candidateProfile?.titleRegex ?? '',
          typeRegex: candidateProfile?.typeRegex ?? '',
          descRegex: candidateProfile?.descRegex ?? '',
          intentSignals: candidateProfile?.intentSignals ?? [],
        },
        userRequirements: summarizeUserRequirements(bossConfig),
        greetingRules: summarizeGreetingRulesForPrompt(bossConfig),
        policy: {
          cacheMustBeNonSensitive: true,
          allowedFraming: 'Evidence-Based Framing only.',
          forbiddenDurableContent: [
            'full resume text',
            'contact information',
            'local filesystem paths',
            'resume image paths',
            'cookies or local storage',
            'API keys or secrets',
            'full greeting text',
          ],
        },
      }),
    },
  ])

  const content = normalizeJsonContent(completion.choices?.[0]?.message?.content ?? '{}')
  try {
    return JSON.parse(content)
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'CAPABILITY_PROFILE_PARSE_FAILED',
        message: err?.message ?? String(err),
      },
    }
  }
}

export function summarizeCapabilityProfileCache (cache) {
  const profile = cache?.profile ?? null
  if (!profile) return null
  return {
    schemaVersion: cache.schemaVersion,
    promptVersion: cache.promptVersion,
    generatedAt: cache.generatedAt,
    sourceSummary: cache.sourceSummary ?? null,
    demonstratedAbilityCount: profile.demonstratedAbilities?.length ?? 0,
    demonstratedAbilities: normalizeAbilityList(profile.demonstratedAbilities, summaryListLimit),
    supportingEvidenceSummaries: normalizeStringList(profile.supportingEvidenceSummaries, summaryListLimit),
    targetRoleDirection: clipText(profile.targetRoleDirection, summaryTextLimit),
    transferableStrengths: normalizeStringList(profile.transferableStrengths, summaryListLimit),
    gaps: normalizeStringList(profile.gaps, summaryListLimit),
    framingBoundaries: normalizeStringList(profile.framingBoundaries, summaryListLimit),
  }
}

function capabilityProfileFailure ({
  code,
  message,
  cacheFilePath,
  status,
}) {
  return {
    ok: false,
    refreshed: false,
    cacheFilePath,
    status,
    error: { code, message },
  }
}

function getStaleReasons ({
  cache,
  currentSourceFingerprints,
  schemaVersion,
  promptVersion,
}) {
  const reasons = []
  if (cache.schemaVersion !== schemaVersion) reasons.push('schema_version_changed')
  if (cache.promptVersion !== promptVersion) reasons.push('prompt_version_changed')
  if (!cache.generatedAt) reasons.push('generated_time_missing')
  else if (Number.isNaN(Date.parse(cache.generatedAt))) reasons.push('generated_time_invalid')
  for (const [key, value] of Object.entries(currentSourceFingerprints)) {
    if (cache.sourceFingerprints?.[key] !== value) {
      reasons.push(`source_fingerprint_mismatch:${key}`)
    }
  }
  return reasons
}

function summarizeCacheMetadata (cache) {
  return {
    schemaVersion: cache.schemaVersion ?? '',
    promptVersion: cache.promptVersion ?? '',
    generatedAt: cache.generatedAt ?? '',
    sourceFingerprints: Object.fromEntries(
      Object.entries(cache.sourceFingerprints ?? {}).filter(([key, value]) => fingerprintKeys.has(key) && boundedText(value, 128))
    ),
  }
}

function buildSourceFingerprints ({ bossConfig = {}, candidateProfile = null } = {}) {
  const sources = buildFingerprintSources({ bossConfig, candidateProfile })
  return Object.fromEntries(
    Object.entries(sources).map(([key, value]) => [key, hashStable(value)])
  )
}

function buildFingerprintSources ({ bossConfig = {}, candidateProfile = null } = {}) {
  return {
    resumeDerivedInput: {
      resumeAvailable: Boolean(candidateProfile?.resumeAvailable),
      expectedJob: candidateProfile?.expectedJob ?? '',
      workYearDesc: candidateProfile?.workYearDesc ?? '',
      resumeMarkdown: candidateProfile?.resumeMarkdown ?? '',
      resumeSignals: candidateProfile?.resumeSignals ?? [],
    },
    targetRoleIntent: {
      expectedJob: candidateProfile?.expectedJob ?? '',
      titleRegex: candidateProfile?.titleRegex ?? '',
      typeRegex: candidateProfile?.typeRegex ?? '',
      descRegex: candidateProfile?.descRegex ?? '',
      intentSignals: candidateProfile?.intentSignals ?? [],
    },
    userRequirements: summarizeUserRequirements(bossConfig),
    greetingRules: summarizeGreetingRulesForFingerprint(bossConfig),
    candidateTarget: {
      expectedJob: candidateProfile?.expectedJob ?? '',
      workYearDesc: candidateProfile?.workYearDesc ?? '',
      recallKeywords: candidateProfile?.recallKeywords ?? [],
      titleRegex: candidateProfile?.titleRegex ?? '',
      typeRegex: candidateProfile?.typeRegex ?? '',
      descRegex: candidateProfile?.descRegex ?? '',
      expectCityList: bossConfig.expectCityList ?? [],
    },
  }
}

function buildSourceSummary ({ bossConfig = {}, candidateProfile = null } = {}) {
  return {
    resumeAvailable: Boolean(candidateProfile?.resumeAvailable),
    expectedJob: redactSensitiveFragments(clipText(candidateProfile?.expectedJob, 120)),
    workYearDesc: redactSensitiveFragments(clipText(candidateProfile?.workYearDesc, 80)),
    recallKeywordCount: candidateProfile?.recallKeywords?.length ?? 0,
    intentSignalCount: candidateProfile?.intentSignals?.length ?? 0,
    resumeSignalCount: candidateProfile?.resumeSignals?.length ?? 0,
    greetingRuleCount: getGreetingRules(bossConfig).length,
    titleRegexConfigured: Boolean(String(candidateProfile?.titleRegex ?? '').trim()),
    typeRegexConfigured: Boolean(String(candidateProfile?.typeRegex ?? '').trim()),
    descRegexConfigured: Boolean(String(candidateProfile?.descRegex ?? '').trim()),
    userRequirementFingerprint: hashStable(summarizeUserRequirements(bossConfig)),
  }
}

function summarizeUserRequirements (bossConfig = {}) {
  return {
    combineRecommendJobFilterType: bossConfig.combineRecommendJobFilterType ?? null,
    anyCombineRecommendJobFilter: bossConfig.anyCombineRecommendJobFilter ?? null,
    staticCombineRecommendJobFilterConditions: bossConfig.staticCombineRecommendJobFilterConditions ?? [],
    isSkipEmptyConditionForCombineRecommendJobFilter: bossConfig.isSkipEmptyConditionForCombineRecommendJobFilter ?? null,
    expectCityList: bossConfig.expectCityList ?? [],
    expectCityNotMatchStrategy: bossConfig.expectCityNotMatchStrategy ?? null,
    strategyScopeOptionWhenMarkJobCityNotMatch: bossConfig.strategyScopeOptionWhenMarkJobCityNotMatch ?? null,
    jobDetailRegExpMatchLogic: bossConfig.jobDetailRegExpMatchLogic ?? null,
    jobNotMatchStrategy: bossConfig.jobNotMatchStrategy ?? null,
    jobNotActiveStrategy: bossConfig.jobNotActiveStrategy ?? null,
  }
}

function summarizeGreetingRulesForPrompt (bossConfig = {}) {
  return getGreetingRules(bossConfig).map(rule => ({
    name: rule.name,
    pattern: rule.pattern,
  }))
}

function summarizeGreetingRulesForFingerprint (bossConfig = {}) {
  return getGreetingRules(bossConfig).map(rule => ({
    name: rule.name,
    pattern: rule.pattern,
    messageFingerprint: hashStable(rule.message),
  }))
}

function normalizeGeneratedCapabilityProfile (generated) {
  const source = generated?.profile && typeof generated.profile === 'object'
    ? generated.profile
    : generated
  return {
    demonstratedAbilities: normalizeAbilityList(source?.demonstratedAbilities, listLimit),
    supportingEvidenceSummaries: normalizeStringList(source?.supportingEvidenceSummaries, listLimit),
    targetRoleDirection: clipText(source?.targetRoleDirection, summaryTextLimit),
    transferableStrengths: normalizeStringList(source?.transferableStrengths, listLimit),
    gaps: normalizeStringList(source?.gaps, listLimit),
    framingBoundaries: normalizeStringList(source?.framingBoundaries, listLimit),
  }
}

function normalizeAbilityList (items, limit) {
  if (!Array.isArray(items)) return []
  const normalized = []
  for (const item of items) {
    const ability = clipText(item?.ability ?? item?.name ?? item, 160)
    const evidenceSummary = clipText(item?.evidenceSummary ?? item?.evidence ?? item?.summary ?? '', summaryTextLimit)
    if (!ability && !evidenceSummary) continue
    normalized.push({ ability, evidenceSummary })
    if (normalized.length >= limit) break
  }
  return normalized
}

function normalizeStringList (items, limit) {
  if (typeof items === 'string') {
    const value = clipText(items, summaryTextLimit)
    return value ? [value] : []
  }
  if (!Array.isArray(items)) return []
  const output = []
  for (const item of items) {
    const value = clipText(item, summaryTextLimit)
    if (!value) continue
    output.push(value)
    if (output.length >= limit) break
  }
  return output
}

function validateCapabilityProfile (profile) {
  const errors = []
  if (!profile.demonstratedAbilities.length) errors.push('demonstratedAbilities')
  if (!profile.supportingEvidenceSummaries.length) errors.push('supportingEvidenceSummaries')
  if (!profile.targetRoleDirection) errors.push('targetRoleDirection')
  if (!profile.transferableStrengths.length) errors.push('transferableStrengths')
  if (!profile.gaps.length) errors.push('gaps')
  if (!profile.framingBoundaries.length) errors.push('framingBoundaries')
  return errors
}

function findSensitiveLeak (value, { bossConfig = {}, candidateProfile = null } = {}) {
  const outputStrings = collectStrings(value)
  for (const output of outputStrings) {
    const intrinsicFragment = extractSensitiveFragments(output)
      .find(fragment => fragment.kind !== 'phone' || !/^\d{4}-\d{2}-\d{2}$/.test(fragment.value))
    if (intrinsicFragment) return intrinsicFragment
  }
  const sensitiveSources = collectSensitiveSources({ bossConfig, candidateProfile })
  for (const source of sensitiveSources) {
    if (!source.value) continue
    for (const output of outputStrings) {
      if (output.includes(source.value)) return source
    }
  }
  return null
}

function collectSensitiveSources ({ bossConfig = {}, candidateProfile = null } = {}) {
  const rawTexts = [
    candidateProfile?.resumeMarkdown,
    getResumeImagePath(bossConfig),
    getDefaultGreeting(bossConfig),
    ...getGreetingRules(bossConfig).map(rule => rule.message),
  ].map(item => String(item ?? '')).filter(Boolean)

  const sources = []
  for (const text of rawTexts) {
    for (const match of extractSensitiveFragments(text)) {
      sources.push(match)
    }
    for (const line of text.split(/\r?\n/)) {
      const normalized = line.trim()
      if (normalized.length >= 80) {
        sources.push({ kind: 'resume_original_line', value: normalized })
      }
    }
  }
  return dedupeSensitiveSources(sources)
}

function dedupeSensitiveSources (sources) {
  const seen = new Set()
  const output = []
  for (const source of sources) {
    const key = `${source.kind}\n${source.value}`
    if (seen.has(key)) continue
    seen.add(key)
    output.push(source)
  }
  return output
}

function collectStrings (value, seen = new WeakSet()) {
  if (value == null) return []
  if (typeof value === 'string') return [value]
  if (typeof value !== 'object') return []
  if (seen.has(value)) return []
  seen.add(value)
  if (Array.isArray(value)) return value.flatMap(item => collectStrings(item, seen))
  return Object.values(value).flatMap(item => collectStrings(item, seen))
}

function clipText (text, maxLength) {
  const normalized = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`
}

function hashStable (value) {
  return crypto
    .createHash('sha256')
    .update(stableSerialize(value))
    .digest('hex')
}

function stableSerialize (value) {
  if (value == null) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => stableSerialize(item)).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(',')}}`
}

function writeJsonAtomically (filePath, value) {
  const directory = path.dirname(filePath)
  fs.mkdirSync(directory, { recursive: true })
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`
  )
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fs.renameSync(temporaryPath, filePath)
  } finally {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath)
  }
}

function normalizeJsonContent (content) {
  const text = String(content ?? '').trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(text)
  const candidate = fenced ? fenced[1].trim() : text
  return extractFirstJsonObject(candidate) ?? candidate
}

function extractFirstJsonObject (text) {
  const source = String(text ?? '')
  const start = source.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < source.length; index++) {
    const char = source[index]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') depth += 1
    if (char === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  return null
}

function isRecord (value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
