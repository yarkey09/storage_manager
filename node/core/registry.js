import { IO_NODE_ERROR_CODES, nodeError } from './errors.js';
import { IoNode } from './node.js';

export class IoNodeRegistry {
  #factories = new Map();

  register(type, factory, { replace = false } = {}) {
    const key = String(type ?? '').trim();
    if (!key || typeof factory !== 'function') {
      throw nodeError(IO_NODE_ERROR_CODES.INVALID_CONFIG, '节点类型和工厂函数不能为空');
    }
    if (this.#factories.has(key) && !replace) {
      throw nodeError(IO_NODE_ERROR_CODES.TYPE_EXISTS, `节点类型已注册：${key}`, {
        details: { type: key },
      });
    }
    this.#factories.set(key, factory);
    return this;
  }

  has(type) {
    return this.#factories.has(String(type));
  }

  types() {
    return [...this.#factories.keys()].sort();
  }

  create(definition, dependencies = {}) {
    const type = String(definition?.type ?? '').trim();
    const factory = this.#factories.get(type);
    if (!factory) {
      throw nodeError(IO_NODE_ERROR_CODES.TYPE_NOT_FOUND, `未知节点类型：${type || '(empty)'}`, {
        details: { type, available: this.types() },
      });
    }
    const node = factory(definition, dependencies);
    if (!(node instanceof IoNode)) {
      throw nodeError(IO_NODE_ERROR_CODES.INVALID_CONFIG, `节点工厂 ${type} 未返回 IoNode`, {
        details: { type },
      });
    }
    return node;
  }
}
