// 仅复用文案校验；完整文案由工作台会话与 Skill 提供。
exports.validateGenerated = (...args) => require('zhifa-source/copywriting-validation.js').validateGenerated(...args);
