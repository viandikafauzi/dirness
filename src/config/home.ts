import { cwdDir, ensureDir, homedir, joinPath, resolveUserPath } from "../platform/fs.ts";

export function resolveDirnessHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.DIRNESS_HOME;
  if (raw !== undefined && raw.trim() !== "") {
    return resolveUserPath(raw.trim(), cwdDir(), homedir());
  }
  return joinPath(homedir(), ".dirness");
}

export interface HomePaths {
  home: string;
  configFile: string;
  secretsFile: string;
  dbFile: string;
  skillsDir: string;
  memoryDir: string;
  extensionsDir: string;
  toolOutputDir: string;
  workspaceDir: string;
}

export function resolvePaths(home: string, workspaceSetting = "", extensionsSetting = ""): HomePaths {
  const workspaceDir =
    workspaceSetting.trim() === ""
      ? joinPath(home, "workspace")
      : resolveUserPath(workspaceSetting.trim(), home, homedir());
  const extensionsDir =
    extensionsSetting.trim() === ""
      ? joinPath(home, "extensions")
      : resolveUserPath(extensionsSetting.trim(), home, homedir());
  return {
    home,
    configFile: joinPath(home, "config.toml"),
    secretsFile: joinPath(home, "secrets.toml"),
    dbFile: joinPath(home, "dirness.db"),
    skillsDir: joinPath(home, "skills"),
    memoryDir: joinPath(home, "memory"),
    extensionsDir,
    toolOutputDir: joinPath(home, "tool-output"),
    workspaceDir,
  };
}

export async function ensureHomeDirs(paths: HomePaths): Promise<void> {
  for (const dir of [
    paths.home,
    paths.skillsDir,
    paths.memoryDir,
    paths.extensionsDir,
    paths.toolOutputDir,
    paths.workspaceDir,
  ]) {
    await ensureDir(dir, 0o700);
  }
}
