import { IO_NODE_ERROR_CODES, nodeError } from './errors.js';

export const NODE_ROLES = Object.freeze(['source', 'sink', 'both']);
export const NODE_STATES = Object.freeze([
  'ready', 'offline', 'unconfigured', 'unauthorized', 'expired', 'error',
]);

export const EMPTY_CAPABILITIES = Object.freeze({
  list: false,
  stat: false,
  mkdir: false,
  importFile: false,
  exportFile: false,
  quota: false,
  fingerprint: false,
  auth: false,
  watch: false,
  delete: false,
});

function requiredText(value, field) {
  const text = String(value ?? '').trim();
  if (!text) {
    throw nodeError(IO_NODE_ERROR_CODES.INVALID_CONFIG, `${field} 不能为空`, {
      details: { field },
    });
  }
  return text;
}

/**
 * 所有 IO 节点的最小契约。同步引擎只依赖这一层，不直接依赖文件系统或云厂商。
 */
export class IoNode {
  constructor({ id, type, name, role = 'both', config = {}, capabilities = {} }) {
    this.id = requiredText(id, 'id');
    this.type = requiredText(type, 'type');
    this.name = requiredText(name, 'name');
    if (!NODE_ROLES.includes(role)) {
      throw nodeError(IO_NODE_ERROR_CODES.INVALID_CONFIG, `无效节点角色：${role}`, {
        nodeId: this.id,
        details: { role, allowed: NODE_ROLES },
      });
    }
    this.role = role;
    this.config = Object.freeze({ ...config });
    this.capabilities = Object.freeze({ ...EMPTY_CAPABILITIES, ...capabilities });
  }

  descriptor() {
    return {
      id: this.id,
      type: this.type,
      name: this.name,
      role: this.role,
      capabilities: this.capabilities,
    };
  }

  supports(capability) {
    return this.capabilities[capability] === true;
  }

  assertCapability(capability) {
    if (!this.supports(capability)) {
      throw nodeError(
        IO_NODE_ERROR_CODES.NOT_SUPPORTED,
        `节点 ${this.name} 不支持 ${capability}`,
        { nodeId: this.id, operation: capability },
      );
    }
  }

  async status() {
    return { ...this.descriptor(), state: 'ready' };
  }

  async list() { return this.#unsupported('list'); }
  async stat() { return this.#unsupported('stat'); }
  async mkdir() { return this.#unsupported('mkdir'); }
  async importFile() { return this.#unsupported('importFile'); }
  async exportFile() { return this.#unsupported('exportFile'); }
  async quota() { return this.#unsupported('quota'); }
  async fingerprint() { return this.#unsupported('fingerprint'); }

  #unsupported(operation) {
    this.assertCapability(operation);
    throw nodeError(IO_NODE_ERROR_CODES.NOT_SUPPORTED, `${operation} 尚未实现`, {
      nodeId: this.id,
      operation,
    });
  }
}
