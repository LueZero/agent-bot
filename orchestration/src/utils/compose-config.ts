import path from 'node:path';

export const COMPOSE_FILES: Readonly<Record<string, string>> = {
  dev: 'docker-compose.yml',
  qas: 'docker-compose-qas.yml',
  prod: 'docker-compose-prod.yml',
};

/** Keep admin start/build operations on the storage mode used to launch this node. */
export function composeFileArgs(
  directory: string,
  environment: string,
  smb = process.env.COMPOSE_SMB === '1',
): string[] {
  const file = Object.hasOwn(COMPOSE_FILES, environment) ? COMPOSE_FILES[environment] : undefined;
  if (!file) throw new Error('Invalid Compose environment');
  const args = ['-f', path.join(directory, file)];
  if (smb) args.push('-f', path.join(directory, 'docker-compose.smb.yml'));
  return args;
}
