export const display = (value) => value == null || value === '' ? 'Unavailable' : value;

export const utc = (value) => value && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString()
  : 'Unavailable';

export const observationLabels = {
  TCP_CONNECTION: 'TCP connection observed',
  TCP_LISTENER: 'TCP listener observed',
  UDP_ENDPOINT: 'UDP endpoint observed',
};
