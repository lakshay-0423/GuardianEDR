using System.Globalization;
using System.Xml;
using System.Xml.Linq;
using Guardian.Agent.Models;

namespace Guardian.Agent.Services;

internal static class SecurityEventParser
{
    internal const int ProcessCreated = 4688;
    internal const string Channel = "Security";
    internal const string Provider = "Microsoft-Windows-Security-Auditing";
    internal const string Query = "*[System[Provider[@Name='Microsoft-Windows-Security-Auditing'] and EventID=4688]]";
    private static readonly XNamespace EventNamespace = "http://schemas.microsoft.com/win/2004/08/events/event";

    internal static WindowsSecurityEventPayload? Parse(string? channel, string? provider, int eventId, byte? version,
        long? recordId, string xml)
    {
        if (channel != Channel || provider != Provider || eventId != ProcessCreated || version is not (0 or 1 or 2)
            || xml.Length > 65536) return null;

        try
        {
            using var input = new StringReader(xml);
            using var reader = XmlReader.Create(input, new XmlReaderSettings
            {
                DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersInDocument = 65536,
            });
            var data = XDocument.Load(reader).Element(EventNamespace + "Event")?.Element(EventNamespace + "EventData");
            if (data is null) return null;

            string? Field(string name) => data.Elements(EventNamespace + "Data")
                .FirstOrDefault(field => (string?)field.Attribute("Name") == name && !field.HasElements)?.Value;

            var pid = ReadPid(Field("NewProcessId"));
            var image = ReadImage(Field("NewProcessName"));
            if (pid is null || image is null) return null;
            return new(Channel, Provider, ProcessCreated, recordId is >= 0
                ? recordId.Value.ToString(CultureInfo.InvariantCulture) : null,
                version.Value, pid.Value, image, ReadPid(Field("ProcessId")),
                version == 2 ? ReadImage(Field("ParentProcessName")) : null);
        }
        catch (XmlException)
        {
            return null;
        }
    }

    private static int? ReadPid(string? value) =>
        value is { Length: >= 3 and <= 18 } && value.StartsWith("0x", StringComparison.OrdinalIgnoreCase)
        && uint.TryParse(value.AsSpan(2), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var pid)
        && pid is > 0 and <= int.MaxValue ? (int)pid : null;

    private static string? ReadImage(string? value)
    {
        if (value is null) return null;
        var name = value.AsSpan((Math.Max(value.LastIndexOf('\\'), value.LastIndexOf('/')) + 1));
        return name.Length is > 0 and <= 255 && !name.IsWhiteSpace() && name.IndexOf('\0') < 0 ? name.ToString() : null;
    }
}
