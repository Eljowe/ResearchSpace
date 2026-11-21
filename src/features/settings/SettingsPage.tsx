import Privacy from './Privacy';
import Providers from './Providers';
import Storage from './Storage';

export default function Settings() {
  return (
    <div className="page">
      <div className="page__head">
        <div className="page__head-main">
          <p className="eyebrow">Settings</p>
          <h1 className="page__title">Providers and privacy</h1>
          <p className="page__sub">
            Choose the provider that drafts briefs. Grounding is always checked locally.
          </p>
        </div>
      </div>

      <div className="page__body">
        <Providers />
        <Privacy />
        <Storage />
      </div>
    </div>
  );
}
