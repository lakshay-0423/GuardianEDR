const display = (value) => value == null || value === '' ? 'Unavailable' : value;
const utc = (value) => value && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString()
  : 'Unavailable';

const FileEventCells = ({ event }) => {
  const file = event.payload ?? {};
  const size = Number.isSafeInteger(file.fileSizeBytes) && file.fileSizeBytes >= 0
    ? `${file.fileSizeBytes.toLocaleString()} bytes` : 'Unavailable';
  const fields = [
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
    ['File name', file.fileName],
    ['Extension', file.extension],
    ['File path', file.path],
    ['Previous path', file.previousPath],
    ['Size', size],
  ];

  return (
    <>
      <td className="file-event-path">
        <strong>{display(file.fileName)}</strong>
        {event.eventType === 'FILE_RENAMED' && <span>Previous path {display(file.previousPath)}</span>}
        <span>{event.eventType === 'FILE_RENAMED' && 'New path '}{display(file.path)}</span>
      </td>
      <td>{size}</td>
      <td>{display(event.source)}</td>
      <td>
        <details className="file-event-details">
          <summary>Details</summary>
          <dl>{fields.map(([label, value]) => (
            <div key={label}><dt>{label}</dt><dd>{display(value)}</dd></div>
          ))}</dl>
        </details>
      </td>
    </>
  );
};

export default FileEventCells;
