using System;
using System.Collections.Generic;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

public sealed class VoicePreview
{
    const int Capacity = 1024 * 1024;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly HashSet<string> Phases = new HashSet<string> {
        "idle", "recording", "recognizing", "sending", "sent",
        "cancelled", "empty", "error", "unconfirmed"
    };
    readonly JavaScriptSerializer json = new JavaScriptSerializer { RecursionLimit = 4 };
    readonly string thread;
    readonly string offline;
    // null until the first poll, empty while offline, otherwise the latest payload.
    string previous;

    public VoicePreview(Guid binding)
    {
        thread = binding.ToString("D");
        offline = json.Serialize(new { op = "voicePreview", thread, phase = "offline", text = "", startedAt = 0 });
    }

    // Release the mapping on every poll so its lifetime follows BBDK.
    string Read()
    {
        byte[] bytes;
        using (var map = MemoryMappedFile.OpenExisting(@"Local\BBDK.Voice." + thread, MemoryMappedFileRights.Read))
        using (var view = map.CreateViewAccessor(0, Capacity, MemoryMappedFileAccess.Read))
        {
            uint sequence = view.ReadUInt32(0);
            if (sequence == 0 || (sequence & 1) != 0) return null;
            Thread.MemoryBarrier();
            int size = view.ReadInt32(4);
            if (size <= 0 || size > Capacity - 8) return "";
            bytes = new byte[size];
            if (view.ReadArray(8, bytes, 0, size) != size) return "";
            Thread.MemoryBarrier();
            if (sequence != view.ReadUInt32(0)) return null;
        }
        return Utf8.GetString(bytes);
    }

    string Encode(string payload)
    {
        var data = json.DeserializeObject(payload) as Dictionary<string, object>;
        object binding, phase, text, startedAt;
        if (data == null || !data.TryGetValue("thread", out binding) || (binding as string) != thread ||
            !data.TryGetValue("phase", out phase) || !Phases.Contains(phase as string) ||
            !data.TryGetValue("text", out text) || !(text is string) ||
            !data.TryGetValue("startedAt", out startedAt) || !(startedAt is int || startedAt is long) ||
            Convert.ToInt64(startedAt) < 0) return null;
        return json.Serialize(new { op = "voicePreview", thread, phase, text, startedAt });
    }

    public string Poll()
    {
        try {
            string payload = Read();
            if (payload == null || payload == previous) return null;
            var message = payload.Length == 0 ? null : Encode(payload);
            if (message != null) {
                previous = payload;
                return message;
            }
        }
        catch (Exception ex) {
            if (!(ex is IOException || ex is UnauthorizedAccessException || ex is ArgumentException ||
                  ex is InvalidOperationException || ex is FormatException || ex is OverflowException)) throw;
        }
        if (previous == "") return null;
        previous = "";
        return offline;
    }
}
