// The roster page's only script. The page works without it — this just
// submits the filter form when the chamber changes, so there is no Apply press.
for (const el of document.querySelectorAll('select[data-autosubmit]')) {
  el.addEventListener('change', () => el.form && el.form.submit());
}
