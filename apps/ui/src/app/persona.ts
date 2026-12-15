/**
 * The mock persona of the design mock-ups (T-0301): which demo user the mock server answers as.
 * Development only. In production it never changes, and the real session decides everything.
 */
export type Persona = 'admin' | 'packer' | 'starter';

let persona: Persona = 'admin';

export function setPersona(p: Persona): void {
  persona = p;
}

export function getPersona(): Persona {
  return persona;
}
