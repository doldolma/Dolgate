const { expect } = require("@playwright/test");

/**
 * 화면에 있는 입력을 있는 대로 다룬다. 무엇이 있는지 적어 두지 않으므로, 새 필드가 생기면 저절로 함께 시험한다.
 *
 * 이름(접근성 이름)으로 찾는다. 이름이 없는 입력은 화면을 읽어 주는 프로그램도 찾지 못하는 것이라 여기서 걸린다.
 */
const INPUT = /^\s*- (textbox|spinbutton|combobox|switch|checkbox)(?: "((?:[^"\\]|\\.)*)")?(.*)$/;

async function listFields(scope) {
  const fields = [];
  for (const line of (await scope.ariaSnapshot()).split("\n")) {
    const [, role, name, rest] = INPUT.exec(line) ?? [];
    if (role && !rest.includes("[disabled]")) {
      fields.push({ role, name: name?.replace(/\\(.)/g, "$1") });
    }
  }
  return fields;
}

const find = (scope, { role, name }) => scope.getByRole(role, { name, exact: true });

async function readField(scope, field) {
  const input = find(scope, field);
  if (field.role === "switch" || field.role === "checkbox") {
    return input.getAttribute("aria-checked").then(async (value) => value ?? String(await input.isChecked()));
  }
  return field.role === "combobox"
    ? input.evaluate((element) => element.selectedOptions[0]?.text ?? "")
    : input.inputValue();
}

/**
 * 모든 입력을 지금과 다른 값으로 바꾸고 이름 → 바뀐 값을 돌려준다. values 에 준 것은 그 값으로 바꾸고, skip 은 그대로 둔다.
 * 하나를 바꾸면 다른 입력이 나타나거나 사라질 수 있어 하나 바꿀 때마다 다시 본다.
 */
async function changeEveryField(scope, { values = {}, skip = [] } = {}) {
  const changed = {};
  for (;;) {
    const fields = await listFields(scope);
    expect(fields.filter(({ name }) => !name), "이름이 없는 입력").toEqual([]);
    const field = fields.find(({ name }) => !(name in changed) && !skip.includes(name));
    if (!field) {
      return changed;
    }
    const input = find(scope, field);
    const before = await readField(scope, field);
    if (field.role === "switch" || field.role === "checkbox") {
      await input.click();
    } else if (field.role === "combobox") {
      const options = await input.evaluate((element) => [...element.options].filter((option) => !option.disabled).map((option) => option.text));
      await input.selectOption({ label: values[field.name] ?? options.findLast((option) => option !== before) });
    } else {
      await input.fill(values[field.name] ?? (field.role === "spinbutton" ? String(Number(before) + 1) : `${field.name} 바꿈`));
      await input.blur();
    }
    changed[field.name] = await readField(scope, field);
    expect(changed[field.name], `${field.name} 이 바뀌지 않았다`).not.toBe(before);
  }
}

/** 지금 화면의 값. names 를 주면 그것만. */
async function readFields(scope, names) {
  const values = {};
  for (const field of await listFields(scope)) {
    if (field.name && (!names || names.includes(field.name))) {
      values[field.name] = await readField(scope, field);
    }
  }
  return values;
}

/** 화면의 값이 이것이 되는지 본다. 창은 빈 채로 먼저 뜨고 값이 뒤따라 채워지므로, 한 번 읽고 견주지 않는다. names 를 주면 그것만. */
async function expectFields(scope, expected, names) {
  await expect(async () => expect(await readFields(scope, names)).toEqual(expected)).toPass({ timeout: 15_000 });
}

module.exports = { changeEveryField, expectFields, listFields, readFields };
