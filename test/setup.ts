import { MockAgent, setGlobalDispatcher, getGlobalDispatcher, type Dispatcher } from 'undici';
import { afterAll, beforeAll } from 'vitest';

let original: Dispatcher;
let agent: MockAgent;

beforeAll(() => {
  original = getGlobalDispatcher();
  agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
});

afterAll(async () => {
  await agent.close();
  setGlobalDispatcher(original);
});
