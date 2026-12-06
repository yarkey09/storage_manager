export { IoNode, EMPTY_CAPABILITIES, NODE_ROLES, NODE_STATES } from './core/node.js';
export { IoNodeRegistry } from './core/registry.js';
export { IO_NODE_ERROR_CODES, IoNodeError } from './core/errors.js';
export { FolderNode, createFolderNode } from './folder/index.js';
export { BaiduNode, createBaiduNode } from './baidu/index.js';

import { IoNodeRegistry } from './core/registry.js';
import { createFolderNode } from './folder/index.js';
import { createBaiduNode } from './baidu/index.js';
import { createSystemPhotosNode } from './photos/index.js';

export function createDefaultRegistry() {
  return new IoNodeRegistry()
    .register('folder', createFolderNode)
    .register('baidu', createBaiduNode)
    .register('photos', createSystemPhotosNode);
}
