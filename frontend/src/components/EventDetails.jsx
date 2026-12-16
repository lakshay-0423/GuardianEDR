import { display, utc } from './eventPresentation';

const EventDetails = ({ event, fields }) => (
  <details className="event-details">
    <summary>Details</summary>
    <dl>{[
      ['Database event ID', event.id],
      ['Producer event ID', event.producerEventId],
      ['Schema version', event.schemaVersion],
      ['Category', event.category],
      ['Event type', event.eventType],
      ['Source', event.source],
      ['Endpoint', event.endpoint?.hostname],
      ['Endpoint ID', event.endpointId],
      ['Occurred (UTC)', utc(event.occurredAt)],
      ['Ingested (UTC)', utc(event.ingestedAt)],
      ...fields,
    ].map(([label, value]) => (
      <div key={label}><dt>{label}</dt><dd>{display(value)}</dd></div>
    ))}</dl>
  </details>
);

export default EventDetails;
