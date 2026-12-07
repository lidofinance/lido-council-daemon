import { Injectable } from '@nestjs/common';
import { readFile } from 'fs/promises';

import { InMemoryConfiguration } from './in-memory-configuration';
import { validateOrReject } from 'class-validator';
import { parseUrlList, SECRET_ENVS, URL_LIST_ENVS } from './secrets';

@Injectable()
export class ConfigLoaderService {
  public async readFile(filePath: string) {
    return await readFile(filePath, 'utf-8');
  }

  public async loadFile(filePath: string, envVarFile: string) {
    try {
      const fileContent = (await this.readFile(filePath))
        .toString()
        .replace(/(\r\n|\n|\r)/gm, '');
      return fileContent;
    } catch (error) {
      const errorCode = (error as any).code;

      switch (errorCode) {
        case 'ENOENT':
          throw new Error(`Failed to load ENV variable from the ${envVarFile}`);
        case 'EACCES':
          throw new Error(
            `Permission denied when trying to read the file specified by ${envVarFile}`,
          );
        case 'EMFILE':
          throw new Error(
            `Too many open files in the system when trying to read the file specified by ${envVarFile}`,
          );
        default:
          throw error;
      }
    }
  }

  public async loadEnvOrFile(
    config: InMemoryConfiguration,
    envName: string,
  ): Promise<string> {
    const envVarFile = envName + '_FILE';
    const filePath = config[envVarFile];

    if (filePath) {
      return await this.loadFile(filePath, envVarFile);
    }

    return config[envName];
  }

  public async loadSecrets(
    config: InMemoryConfiguration,
  ): Promise<InMemoryConfiguration> {
    for (const name of SECRET_ENVS) {
      const value = await this.loadEnvOrFile(config, name);
      const isListFile = URL_LIST_ENVS.includes(name) && config[`${name}_FILE`];
      config[name as string] = isListFile ? parseUrlList(value) : value;
    }

    await validateOrReject(config, {
      validationError: { target: false, value: false },
    });

    return config;
  }
}
