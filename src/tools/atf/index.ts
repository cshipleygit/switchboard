import type { ToolDefinition } from '../../server/define-tool.js';
import { atfStepConfigGet, atfStepConfigList } from './configs.js';
import { atfEnvironmentCheck } from './environment.js';
import { atfStepAdd, atfStepRemove, atfStepReorder, atfStepUpdate } from './steps.js';
import {
  atfSuiteAddTests,
  atfSuiteCreate,
  atfSuiteGet,
  atfSuiteList,
  atfSuiteRemoveTest,
} from './suites.js';
import { atfTestCreate, atfTestGet, atfTestList, atfTestUpdate } from './tests.js';

/** SPEC §11.6, ATF authoring (16 of 19). M21 adds suite runs, run status and results. */
export const ATF_TOOLS: readonly ToolDefinition[] = [
  atfEnvironmentCheck,
  atfStepConfigList,
  atfStepConfigGet,
  atfTestList,
  atfTestGet,
  atfTestCreate,
  atfTestUpdate,
  atfStepAdd,
  atfStepUpdate,
  atfStepRemove,
  atfStepReorder,
  atfSuiteList,
  atfSuiteGet,
  atfSuiteCreate,
  atfSuiteAddTests,
  atfSuiteRemoveTest,
];
