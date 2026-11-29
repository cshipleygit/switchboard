import {
  NodeConnectionTypes,
  NodeOperationError,
  type IDataObject,
  type IExecuteFunctions,
  type INodeExecutionData,
  type INodeType,
  type INodeTypeDescription,
} from 'n8n-workflow';

import {
  CheckSetupError,
  checkDraft,
  DEFAULT_CITATION_PATTERN,
  DEFAULT_SUBJECT_TOOL,
  type CheckOptions,
} from './citations';

/** Output indexes, in the order of `outputNames`. */
export const ACCEPTED = 0;
export const REJECTED = 1;
export const SIGN_IN_FAILED = 2;

export class SwitchboardCitationCheck implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Switchboard Citation Check',
    name: 'switchboardCitationCheck',
    icon: 'file:switchboard.svg',
    group: ['transform'],
    version: 1,
    subtitle: 'Check an agent draft against its tool calls',
    description:
      "Passes an AI Agent's draft only if every record number it cites came back from a ServiceNow tool call in the same run",
    defaults: { name: 'Switchboard Citation Check' },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main, NodeConnectionTypes.Main, NodeConnectionTypes.Main],
    outputNames: ['Accepted', 'Rejected', 'Sign-in Failed'],
    properties: [
      {
        displayName:
          'Turn on "Return Intermediate Steps" in the AI Agent node. Without them no citation can be checked, and every draft is rejected.',
        name: 'notice',
        type: 'notice',
        default: '',
      },
      {
        displayName: 'Record Number',
        name: 'subjectNumber',
        type: 'string',
        default: '',
        required: true,
        placeholder: 'INC0010001',
        description:
          'Number of the record the draft is about. The agent must have read it in this run.',
      },
      {
        displayName: 'Record Sys ID',
        name: 'subjectSysId',
        type: 'string',
        default: '',
        description:
          'Optional. Passed through to the output so later nodes can write to the record.',
      },
      {
        displayName: 'Draft',
        name: 'draft',
        type: 'string',
        typeOptions: { rows: 4 },
        default: '={{ $json.output }}',
        description: "The AI Agent node's answer",
      },
      {
        displayName: 'Intermediate Steps',
        name: 'intermediateSteps',
        type: 'json',
        default: '={{ $json.intermediateSteps }}',
        description: "The AI Agent node's intermediate steps (its tool calls and their results)",
      },
      {
        displayName: 'Options',
        name: 'options',
        type: 'collection',
        placeholder: 'Add Option',
        default: {},
        options: [
          {
            displayName: 'Citation Pattern',
            name: 'citationPattern',
            type: 'string',
            default: DEFAULT_CITATION_PATTERN,
            description:
              'Regular expression for a record number in the draft, matched without regard to case',
          },
          {
            displayName: 'Require a Citation',
            name: 'requireCitation',
            type: 'boolean',
            default: true,
            description: 'Whether a draft that cites no record is rejected',
          },
          {
            displayName: 'Require the Record to Be Read',
            name: 'requireSubjectRead',
            type: 'boolean',
            default: true,
            description: 'Whether the agent must have read the record with the tool below',
          },
          {
            displayName: 'Read Tool',
            name: 'subjectTool',
            type: 'string',
            default: DEFAULT_SUBJECT_TOOL,
            description:
              'Name of the tool that reads the record. A tool whose name ends with it counts, since the MCP Client Tool adds a prefix.',
          },
        ],
      },
    ],
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const outputs: INodeExecutionData[][] = [[], [], []];

    for (let i = 0; i < items.length; i++) {
      try {
        const subjectNumber = String(this.getNodeParameter('subjectNumber', i, ''));
        const subjectSysId = String(this.getNodeParameter('subjectSysId', i, ''));
        const draft = this.getNodeParameter('draft', i, '');
        const intermediateSteps = this.getNodeParameter('intermediateSteps', i, []);
        const options = this.getNodeParameter('options', i, {}) as CheckOptions;

        const result = checkDraft({ draft, intermediateSteps, subjectNumber, options });
        const json: IDataObject = {
          sys_id: subjectSysId,
          number: subjectNumber.trim(),
          accepted: result.accepted,
          authFailed: result.authFailed,
          reason: result.reason,
          citations: result.citations,
          unknown: result.unknown,
          draft: result.draft,
        };
        const target = result.authFailed ? SIGN_IN_FAILED : result.accepted ? ACCEPTED : REJECTED;
        outputs[target]?.push({ json, pairedItem: { item: i } });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (this.continueOnFail()) {
          outputs[REJECTED]?.push({ json: { error: message }, pairedItem: { item: i } });
          continue;
        }
        throw new NodeOperationError(this.getNode(), message, {
          itemIndex: i,
          description:
            error instanceof CheckSetupError
              ? 'Check the node settings.'
              : 'The check could not run.',
        });
      }
    }
    return outputs;
  }
}
