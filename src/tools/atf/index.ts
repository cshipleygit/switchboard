import type { ToolDefinition } from '../../server/define-tool.js';
import { atfStepConfigGet, atfStepConfigList } from './configs.js';
import { atfEnvironmentCheck } from './environment.js';
import { atfRunResults, atfRunStatus, atfSuiteRun } from './runs.js';
import { atfStepAdd, atfStepRemove, atfStepReorder, atfStepUpdate } from './steps.js';
import {
  atfSuiteAddTests,
  atfSuiteCreate,
  atfSuiteGet,
  atfSuiteList,
  atfSuiteRemoveTest,
} from './suites.js';
import { atfTestRun } from './single.js';
import { atfTestCreate, atfTestGet, atfTestList, atfTestUpdate } from './tests.js';

/** SPEC §11.6: ATF authoring (M20), execution (M21) and single-test runs (M27), 20 tools. */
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
  atfSuiteRun,
  atfTestRun,
  atfRunStatus,
  atfRunResults,
];
