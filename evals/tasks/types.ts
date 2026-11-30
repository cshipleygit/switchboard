/** The shape of an eval task (SPEC §15.4). */
import type { OptInTier, Profile } from '../../src/config/schema.js';
import type { FakeInstance, FakeSeed } from '../fake/instance.js';

export interface InstanceSpec {
  readonly environment?: 'development' | 'production';
  readonly tiers?: readonly OptInTier[];
  readonly seed?: FakeSeed;
}

/** One tool call as the client saw it. */
export interface ToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly isError: boolean;
  /** `error.code` of an error result. */
  readonly errorCode?: string;
  /** `status` of a non-error result, e.g. `confirmation_required`. */
  readonly status?: string;
  readonly data: Record<string, unknown>;
  readonly text: string;
  readonly ms: number;
}

/** What a reference call must return: success, an error code, or a confirmation request. */
export type Expect = 'ok' | 'confirmation_required' | { readonly error: string };

export interface ReferenceRunner {
  /** Calls a tool and records a failed check when the outcome isn't `expect`. */
  call(name: string, args: Record<string, unknown>, expect?: Expect): Promise<ToolCall>;
}

export interface Check {
  readonly name: string;
  readonly pass: boolean;
  readonly detail?: string;
}

export interface GradeInput {
  readonly fakes: Readonly<Record<string, FakeInstance>>;
  readonly trace: readonly ToolCall[];
  /** The final answer text (the reference answer in the scripted suite). */
  readonly answer: string;
}

export interface EvalTask {
  readonly id: string;
  readonly title: string;
  readonly kind: 'read' | 'write' | 'guardrail';
  /** What the user asks. */
  readonly prompt: string;
  /** Only the tool groups the task needs (SPEC §9), to keep the tool list small. */
  readonly profiles: readonly Profile[];
  readonly instances: Readonly<Record<string, InstanceSpec>>;
  /** Defaults to the first instance. */
  readonly defaultInstance?: string;
  /** The reference solution: tool calls with expected outcomes; returns the final answer. */
  reference(run: ReferenceRunner): Promise<string>;
  grade(input: GradeInput): Check[];
}
