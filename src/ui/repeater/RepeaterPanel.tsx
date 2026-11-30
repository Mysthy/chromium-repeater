export function RepeaterPanel(props: { focusTabId?: string }) {
  return (
    <section className="repeater-stub" aria-label="Repeater">
      <div className="repeater-stub-card">
        <h2>Repeater coming soon</h2>
        <p className="muted">
          Saved Repeater tabs are already stored in IndexedDB and will open here once the Repeater module is enabled.
        </p>
        {props.focusTabId && (
          <p className="mono repeater-stub-focus">
            Queued tab ID: {props.focusTabId}
          </p>
        )}
      </div>
    </section>
  );
}
