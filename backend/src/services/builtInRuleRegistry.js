const { z } = require('zod');
const { isDeepStrictEqual } = require('node:util');
const { prepareBuiltInRule } = require('../validations/detectionRule.validation');

const ruleIdentity = {
  name: z.string().max(48).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  version: z.number().int().min(1).max(2147483647),
};
const windowsName = z.string().min(1).max(255).refine((value) =>
  value === value.trim() && !/[\\/:*?"<>|\x00-\x1f]/.test(value) && !/^\.{1,2}$/.test(value));
const windowsPath = z.string().max(512).refine((value) => {
  if (!/^[a-zA-Z]:\\/.test(value) || /[/:*?"<>|\x00-\x1f]/.test(value.slice(2))) return false;
  return value.slice(3).split('\\').every((segment) =>
    segment.length > 0 && segment === segment.trim() && !segment.endsWith('.'));
}, 'Expected an exact drive-qualified Windows path with ordinary path segments');
const equals = (field, value) => ({ operator: 'equals', field, value });

// Registration adds immutable definitions only. Policy activation is separate.
const registerBuiltInRule = async (db, input) => {
  const { key, version, category, definition } = prepareBuiltInRule(input);
  return db.$transaction(async (tx) => {
    await tx.detectionRule.createMany({ data: { key }, skipDuplicates: true });
    const rule = await tx.detectionRule.findUniqueOrThrow({ where: { key }, select: { id: true } });
    await tx.detectionRuleVersion.createMany({ data: { ruleId: rule.id, version, category, definition }, skipDuplicates: true });
    const existing = await tx.detectionRuleVersion.findUniqueOrThrow({
      where: { ruleId_version: { ruleId: rule.id, version } },
    });
    if (existing.category !== category || !isDeepStrictEqual(existing.definition, definition)) {
      throw new Error('Built-in rule version already exists with different content');
    }
    return existing;
  });
};

module.exports = { ruleIdentity, windowsName, windowsPath, equals, registerBuiltInRule };
