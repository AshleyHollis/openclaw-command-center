import 'openclaw/plugin-sdk/gateway-request-authority';
import { registerBridgeMethods as registerBridge, registerNativeSessionNavigation as registerNavigation } from '../../src/bridge/register.mjs';
import { registerEntityHistoryBridge as registerHistory } from '../../src/bridge/entity-history.mjs';

// These unit fixtures call the registered handler directly. Supply the same
// request-local frame the pinned Gateway normally installs before dispatch.
export function withFixtureGatewayAuthority(use, { client, authority = {
  scopes: ['operator.admin'], requiresSessionReadTarget: false, assertCurrent() {}
} } = {}) {
  const invocation = globalThis[Symbol.for('openclaw.pluginInstanceInvocation')];
  const RuntimeFrame = globalThis[Symbol.for('openclaw.pluginRuntimeExecutionFrame')];
  const frame = invocation.getFrame();
  return invocation.runFrame(new RuntimeFrame(frame ?? {}, {
    client, readRequestAuthority: source => source === client ? authority : undefined
  }, frame?.generationRegistry), use);
}

export const registerBridgeMethods = (api, ...options) => registerBridge(fixtureGatewayApi(api), ...options);
export const registerNativeSessionNavigation = (api, ...options) => registerNavigation(fixtureGatewayApi(api), ...options);
export const registerEntityHistoryBridge = (api, ...options) => registerHistory(fixtureGatewayApi(api), ...options);

export function fixtureGatewayApi(api) {
  const wrapped = Object.create(api);
  if (typeof api.registerGatewayMethod === 'function') wrapped.registerGatewayMethod = (method, handler, options) => {
    api.registerGatewayMethod(method, request => withFixtureGatewayAuthority(() => handler(request), { client: request.client }), options);
  };
  if (typeof api.registerHttpRoute === 'function') wrapped.registerHttpRoute = route => {
    api.registerHttpRoute({ ...route,
      handler: (req, res) => withFixtureGatewayAuthority(() => route.handler(req, res)) });
  };
  return wrapped;
}
