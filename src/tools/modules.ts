// The list of tool modules. NOTHING ELSE belongs in this file.
//
// To add a module (a file in src/tools/ exporting a `ToolModule`):
//   1. add ONE import line to the import block, in alphabetical order by file name;
//   2. add ONE element to `toolModules`, on its own line, in the same order.
//
// The order here only decides where NEW tools appear in tools/list (the 20
// original tools are pinned in src/tools/index.ts). This file merges with
// `merge=union` (.gitattributes), so parallel branches that each add a line
// combine without conflicts; that only works while every line stays
// independent of its neighbours, hence one module per line, trailing commas.

import type { ToolModule } from "./registry.js";

import { authTools } from "./auth.js";
import { fieldTools } from "./fields.js";
import { issueMetaTools } from "./issue-meta.js";
import { issueTools } from "./issues.js";
import { itemTools } from "./items.js";
import { iterationTools } from "./iterations.js";
import { milestoneTools } from "./milestones.js";
import { projectAdminTools } from "./project-admin.js";
import { projectTools } from "./projects.js";
import { readTools } from "./read.js";
import { repositoryTools } from "./repositories.js";
import { statusTools } from "./status.js";
import { subissueTools } from "./subissues.js";

export const toolModules: readonly ToolModule[] = [
  authTools,
  fieldTools,
  issueMetaTools,
  issueTools,
  itemTools,
  iterationTools,
  milestoneTools,
  projectAdminTools,
  projectTools,
  readTools,
  repositoryTools,
  statusTools,
  subissueTools,
];
