'use strict';

(() => {
  const timeZone = 'Africa/Nairobi';
  const windowMilliseconds = 365 * 24 * 60 * 60 * 1000;
  const dateLabels = new Intl.DateTimeFormat('en-KE', { timeZone, dateStyle: 'medium', timeStyle: 'short' });
  const localFields = new Intl.DateTimeFormat('en-KE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });

  function localInputValue(input) {
    const parts = Object.fromEntries(localFields.formatToParts(new Date(input)).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function plannerForm(draft, save) {
    const form = element('form', 'stack-form');
    const label = element('label', 'field', 'Planned publish time (Nairobi, UTC+03:00)');
    const input = element('input');
    input.type = 'datetime-local';
    input.required = true;
    input.min = localInputValue(Date.now() + 60000);
    input.max = localInputValue(Date.now() + windowMilliseconds);
    if (draft.scheduledFor) input.value = localInputValue(draft.scheduledFor);
    label.append(input);

    const current = draft.scheduledFor ? `Planned for ${dateLabels.format(new Date(draft.scheduledFor))} EAT` : 'No planned time';
    const status = element('p', 'row-description', current);
    const actions = element('div', 'row-actions');
    const submit = element('button', 'button secondary compact', 'Save planned time');
    submit.type = 'submit';
    const clear = element('button', 'button secondary compact', 'Clear planned time');
    clear.type = 'button';
    actions.append(submit, clear);
    clear.hidden = !draft.scheduledFor;

    const feedback = element('p', 'form-error');
    feedback.setAttribute('role', 'alert');
    feedback.hidden = true;
    form.append(status, label);
    if (draft.status === 'approved') {
      form.append(element('p', 'row-description', 'Changing the planned time requires approval again.'));
    }
    form.append(actions, feedback);

    let busy = false;
    async function update(button, value) {
      if (busy) return;
      busy = true;
      input.disabled = true;
      submit.disabled = true;
      clear.disabled = true;
      feedback.hidden = true;
      try {
        await save(draft.id, value, button, feedback);
      } catch {
        feedback.textContent = 'Could not update the planned time. Try again.';
        feedback.hidden = false;
      } finally {
        busy = false;
        input.disabled = false;
        submit.disabled = false;
        clear.disabled = false;
      }
    }

    form.addEventListener('submit', event => {
      event.preventDefault();
      const date = new Date(`${input.value}+03:00`);
      if (!Number.isFinite(date.getTime())) return;
      void update(submit, date.toISOString());
    });
    clear.addEventListener('click', () => void update(clear, null));
    return form;
  }

  window.CafeDraftPlanner = {
    mount(list, drafts, save) {
      const rows = list.querySelectorAll('[data-draft-row]');
      const byId = new Map(drafts.map(draft => [String(draft.id), draft]));
      for (const row of rows) {
        const draft = byId.get(row.dataset.draftRow);
        if (draft) row.append(plannerForm(draft, save));
      }
    },
  };
})();
