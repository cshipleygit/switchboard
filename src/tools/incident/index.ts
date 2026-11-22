import type { ToolDefinition } from '../../server/define-tool.js';
import { incidentGet, incidentSearch } from './read.js';
import { incidentAddNote, incidentCreate, incidentResolve, incidentUpdate } from './write.js';

/** SPEC §8.3: six incident tools. */
export const INCIDENT_TOOLS: readonly ToolDefinition[] = [
  incidentSearch,
  incidentGet,
  incidentCreate,
  incidentUpdate,
  incidentAddNote,
  incidentResolve,
];
