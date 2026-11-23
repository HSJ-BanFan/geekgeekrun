import fs from 'node:fs'
import path from 'node:path'
import { getAuditLogPath, getAuditLogReadPaths } from './config.mjs'
import { redactSensitiveFragments } from './sensitive-text.mjs'

const redactedValue = '[REDACTED]'
const jdSummaryMaxLength = 240
const jdEvidenceSnippetMaxLength = 160
const jdEvidenceSnippetLimit = 3
const sensitiveExactKeys = new Set([
  'apikey',
  'api_key',
  'authorization',
  'authorizationtokenid',
  'greetingmessage',
  'imagepath',
  'localstorage',
  'password',
  'providerapisecret',
  'resumeimagepath',
  'secret',
  'token',
  'tokenid',
])
const codeLikeKeys = new Set([
  'reasoncode',
])
const greetingTextKeys = new Set([
  'deliverygreeting',
  'deliverygreetingmessage',
  'deliverygreetingtext',
  'deliverymessage',
  'fallbackgreeting',
  'generatedgreeting',
  'generatedgreetingmessage',
  'generatedgreetingtext',
  'personalizedgreeting',
  'personalizedgreetingmessage',
  'personalizedgreetingtext',
  'presetgreeting',
  'presetgreetingmessage',
  'presetgreetingtext',
  'selectedgreeting',
  'selectedgreetingmessage',
  'selectedgreetingtext',
])
const jdTextKeys = new Set([
  'jd',
  'jobdescription',
  'postdescription',
  'positiondescription',
  'jobdetail',
  'jobdetails',
  'positiondetail',
])
const possibleJdTextKeys = new Set([
  'description',
  'detail',
  'innertext',
  'text',
  'visibletext',
])
const evidenceSnippetKeys = new Set([
  'segment',
  'snippet',
])
const jdEvidenceCuePattern = /responsibilit|requirement|qualification|任职|岗位|职位|职责|要求|负责|熟悉|掌握|具备|优先|加分|经验|技术栈|开发|维护|搭建/i

export function createRunId () {
  return `job-agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function appendAuditLog (entry, { auditFile } = {}) {
  const filePath = auditFile || getAuditLogPath()
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const record = sanitizeForAudit({
    timestamp: new Date().toISOString(),
    ...entry,
  })
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8')
  return {
    dryRun: false,
    auditFile: filePath,
    record,
  }
}

export function readAuditLog ({ auditFile, runtimeContext } = {}) {
  const candidates = getAuditLogReadPaths({ auditFile, runtimeContext })
  const candidate = candidates.find(item => fs.existsSync(item.path)) ?? candidates[0]
  if (!candidate) {
    return {
      ok: true,
      reasonCode: null,
      auditFile: null,
      source: null,
      records: [],
    }
  }
  if (!fs.existsSync(candidate.path)) {
    return {
      ok: true,
      reasonCode: null,
      auditFile: candidate.path,
      source: candidate.source,
      records: [],
    }
  }

  try {
    const records = fs.readFileSync(candidate.path, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => sanitizeForAudit(JSON.parse(line)))
    return {
      ok: true,
      reasonCode: null,
      auditFile: candidate.path,
      source: candidate.source,
      records,
    }
  } catch {
    return {
      ok: false,
      reasonCode: 'AUDIT_LOG_INVALID',
      auditFile: candidate.path,
      source: candidate.source,
      records: [],
    }
  }
}

export function buildAuditRecord ({
  runId,
  command,
  dryRun,
  extraction,
  profile,
  candidateProfile,
  ruleEvaluation,
  llmEvaluation,
  finalDecision,
  actions = [],
  errors = [],
}) {
  return {
    runId,
    command,
    dryRun: Boolean(dryRun),
    extraction: extraction
      ? {
          source: extraction.source,
          rawUrl: extraction.raw?.url,
          recallKeyword: extraction.profile?.recallKeyword ?? extraction.raw?.pageQuery,
        }
      : null,
    profile: summarizeProfile(profile ?? extraction?.profile),
    candidateProfile,
    ruleEvaluation,
    llmEvaluation,
    finalDecision,
    actions,
    errors,
  }
}

export function sanitizeForAudit (value, seen = new WeakSet()) {
  if (value == null) return value
  if (typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map(item => sanitizeForAudit(item, seen))
  }
  const output = {}
  for (const [key, item] of Object.entries(value)) {
    const normalizedKey = normalizeAuditKey(key)
    if (isSensitiveKey(key)) {
      output[key] = redactedValue
      continue
    }
    if (typeof item === 'string' && codeLikeKeys.has(normalizedKey)) {
      output[key] = item
      continue
    }
    if (typeof item === 'string' && isJdTextKey(key, item)) {
      output[key] = summarizeJdForAudit(item)
      continue
    }
    if (typeof item === 'string' && isEvidenceSnippetKey(key)) {
      output[key] = clipAuditText(item, jdEvidenceSnippetMaxLength)
      continue
    }
    if (typeof item === 'string') {
      output[key] = redactSensitiveFragments(item)
      continue
    }
    output[key] = sanitizeForAudit(item, seen)
  }
  return output
}

function isSensitiveKey (key) {
  const normalized = normalizeAuditKey(key)
  return sensitiveExactKeys.has(normalized) ||
    isGreetingTextKey(normalized) ||
    normalized.endsWith('secret') ||
    normalized.endsWith('apikey') ||
    normalized.endsWith('token') ||
    normalized.includes('cookie')
}

function isGreetingTextKey (normalized) {
  return greetingTextKeys.has(normalized) ||
    (normalized.includes('greeting') && (
      normalized.endsWith('message') ||
      normalized.endsWith('text') ||
      normalized.endsWith('content')
    ))
}

function isJdTextKey (key, value) {
  const normalized = normalizeAuditKey(key)
  return jdTextKeys.has(normalized) ||
    (possibleJdTextKeys.has(normalized) && looksLikeJdText(value))
}

function isEvidenceSnippetKey (key) {
  return evidenceSnippetKeys.has(normalizeAuditKey(key))
}

function normalizeAuditKey (key) {
  return String(key).replace(/[^a-z0-9_]/gi, '').toLowerCase()
}

function summarizeProfile (profile) {
  if (!profile) return null
  const jdAudit = summarizeJdForAudit(profile.jd)
  return {
    jobId: profile.jobId,
    title: profile.title,
    company: profile.company,
    city: profile.city,
    salary: profile.salary,
    experience: profile.experience,
    degree: profile.degree,
    labels: profile.labels,
    jdSummary: jdAudit.summary,
    jdEvidenceSnippets: jdAudit.evidenceSnippets,
    jdOriginalCharacterCount: jdAudit.originalCharacterCount,
    jdOmittedCharacterCount: jdAudit.omittedCharacterCount,
    recallKeyword: profile.recallKeyword,
    bossName: profile.bossName,
    bossTitle: profile.bossTitle,
  }
}

function summarizeJdForAudit (text) {
  const original = String(text ?? '')
  const normalized = normalizeAuditText(original)
  const redacted = redactSensitiveFragments(normalized)
  return {
    summary: clipAuditText(redacted, jdSummaryMaxLength),
    evidenceSnippets: extractJdEvidenceSnippets(redacted),
    originalCharacterCount: original.length,
    omittedCharacterCount: Math.max(0, redacted.length - jdSummaryMaxLength),
  }
}

function extractJdEvidenceSnippets (text) {
  const segments = splitJdSegments(text)
  const prioritized = segments.filter(segment => jdEvidenceCuePattern.test(segment))
  const snippets = []
  const seen = new Set()
  for (const segment of [...prioritized, ...segments]) {
    const snippet = clipAuditText(segment, jdEvidenceSnippetMaxLength)
    const key = snippet.toLowerCase()
    if (!snippet || seen.has(key)) continue
    seen.add(key)
    snippets.push(snippet)
    if (snippets.length >= jdEvidenceSnippetLimit) return snippets
  }
  return snippets
}

function splitJdSegments (text) {
  return normalizeAuditText(text)
    .split(/[\r\n。；;，,.!！?？]+/)
    .map(item => clipAuditText(item, jdEvidenceSnippetMaxLength))
    .filter(Boolean)
}

function looksLikeJdText (text) {
  const normalized = normalizeAuditText(text)
  return normalized.length > jdSummaryMaxLength || jdEvidenceCuePattern.test(normalized)
}

function normalizeAuditText (text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function clipAuditText (text, maxLength) {
  const normalized = normalizeAuditText(text).replace(/\s+/g, ' ')
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`
}
