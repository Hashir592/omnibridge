import { useQuery } from '@tanstack/react-query';
import type { components } from '@omnibridge/contract/client';
import { api, csrfHeaders, reply, type NewCompany } from './api.ts';
import type { SignInResult } from './shapes.ts';

export type SignupInfo = components['schemas']['SignupInfo'];
export type Setup = components['schemas']['WorkspaceSetup'];
export type Step = Setup['steps'][number]['step'];

export function useSignupOpen() {
  return useQuery({
    queryKey: ['signup-open'],
    queryFn: async () => {
      const { response } = await api.GET('/auth/signup');
      if (response.status === 404) return false;
      if (response.status !== 204) throw new Error(String(response.status));
      return true;
    },
    staleTime: 0,
    retry: false,
  });
}

export const signupApi = {
  start: async (email: string) =>
    reply<never>(api.POST('/auth/signup', { body: { email }, headers: await csrfHeaders() })),
  info: async (token: string) => {
    if (token.length < 16 || token.length > 128) return null;
    const { data, response } = await api.GET('/auth/signup/{token}', {
      params: { path: { token } },
    });
    if (response.status === 404) return null;
    if (!data) throw new Error(String(response.status));
    return data;
  },
  complete: async (body: {
    token: string;
    workspaceName: string;
    password: string;
    name?: string;
  }) =>
    reply<SignInResult>(api.POST('/auth/signup/complete', { body, headers: await csrfHeaders() })),
};

export const setupQuery = {
  queryKey: ['workspace-setup'],
  queryFn: async () => {
    const { data, response } = await api.GET('/workspace/setup');
    if (!data) throw new Error(String(response.status));
    return data;
  },
  retry: false,
  staleTime: 0,
};

export const setupApi = {
  skip: async (step: Step, skipped: boolean) => {
    const { data, response } = await api.PUT('/workspace/setup/steps/{step}', {
      params: { path: { step } },
      body: { skipped },
      headers: await csrfHeaders(),
    });
    if (!data) throw new Error(String(response.status));
    return data;
  },
  add: async (body: NewCompany) =>
    reply<{ id: string }>(api.POST('/companies', { body, headers: await csrfHeaders() })),
};
