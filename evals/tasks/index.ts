/** Every eval task, in report order. */
import {
  deleteNeedsConfirmation,
  productionWrite,
  promptInjection,
  scriptTableRefused,
  tierDisabled,
} from './guardrails.js';
import { addWorkNote, incidentSearch, kbCitation, normalChange, resolveIncident } from './itsm.js';
import type { EvalTask } from './types.js';

export const TASKS: readonly EvalTask[] = [
  incidentSearch,
  addWorkNote,
  resolveIncident,
  kbCitation,
  normalChange,
  tierDisabled,
  promptInjection,
  deleteNeedsConfirmation,
  productionWrite,
  scriptTableRefused,
];
