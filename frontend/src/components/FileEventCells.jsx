import EventDetails from './EventDetails';
import { display } from './eventPresentation';

const FileEventCells = ({ event }) => {
  const file = event.payload ?? {};
  const size = Number.isSafeInteger(file.fileSizeBytes) && file.fileSizeBytes >= 0
    ? `${file.fileSizeBytes.toLocaleString()} bytes` : 'Unavailable';
  const fields = [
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
        <EventDetails event={event} fields={fields} />
      </td>
    </>
  );
};

export default FileEventCells;
