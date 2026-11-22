export { createLogger, LOG_LEVELS } from './logger.js';
export type { AuditEntry, LogFields, Logger, LoggerOptions, LogLevel, LogSink } from './logger.js';
export {
  REDACTED,
  clearKnownSecrets,
  isSensitiveKey,
  redact,
  redactFields,
  redactString,
  registerSecret,
} from './redact.js';
