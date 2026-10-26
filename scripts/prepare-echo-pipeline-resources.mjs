import fs from 'node:fs/promises';
import { tsImport } from 'tsx/esm/api';
import { pathToFileURL } from 'node:url';
/** Copy a separately pinned source closure; never discover files from an author's Echo checkout. */
export async function prepareEchoPipelineResources({ source, destination, modulePath }) {
  const { verifyEchoPipelineResources } = await tsImport(pathToFileURL(modulePath).href, import.meta.url);
  await verifyEchoPipelineResources(source);
  await fs.cp(source, destination, { recursive: true, errorOnExist: true, force: false });
  await verifyEchoPipelineResources(destination);
}
