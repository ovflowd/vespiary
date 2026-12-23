import { expect, userEvent, within } from 'storybook/test';

/** @param {HTMLElement} root - Form container
 * @param {string} label - Chip input label
 * @param {string} text - Uncommitted entry
 * @param {{local?:boolean, button?:string}} [options] - Validation mode and save label */
export async function saveWithoutEnter(
  root,
  label,
  text,
  { local = false, button = 'Save' } = {}
) {
  const view = within(root);
  const input = await view.findByRole('textbox', { name: label });
  await userEvent.type(input, text);
  const save = view.getByRole('button', { name: button });
  await expect(save).toBeEnabled();
  await userEvent.click(save);
  await expect(input).toBeVisible();
  await expect(input).toHaveValue(text);
  if (local) {
    await expect(input).toBeInvalid();
  } else {
    const warning = await view.findByText(/Add or clear it before saving/);
    await expect(warning).toBeVisible();
  }
  await userEvent.type(input, '{Enter}');
  await expect(input).toHaveValue('');
  await expect(input).toBeValid();
}
