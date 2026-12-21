using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using System.Windows.Forms.Integration;
using Microsoft.Terminal.Wpf;

sealed class Embedded : IDisposable, IMessageFilter
{
    readonly Form owner;
    readonly Control webView;
    readonly Action<string> sendBridge;
    readonly Action<string> sendWeb;
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly Dictionary<string, Pane> panes = new Dictionary<string, Pane>();
    bool split;

    public Embedded(Form owner, Control webView, Action<string> sendBridge, Action<string> sendWeb)
    {
        this.owner = owner;
        this.webView = webView;
        this.sendBridge = sendBridge;
        this.sendWeb = sendWeb;
        Application.AddMessageFilter(this);
    }

    void ToBridge(object msg) { sendBridge(json.Serialize(msg)); }
    void ToWeb(object msg) { sendWeb(json.Serialize(msg)); }

    [DllImport("user32.dll")]
    static extern short GetKeyState(int key);

    public bool PreFilterMessage(ref System.Windows.Forms.Message msg)
    {
        const int WM_KEYDOWN = 0x100, WM_SYSKEYDOWN = 0x104;
        if (msg.Msg != WM_KEYDOWN && msg.Msg != WM_SYSKEYDOWN) return false;
        var key = (Keys)msg.WParam.ToInt32();
        bool direction = key == Keys.H || key == Keys.J || key == Keys.K || key == Keys.L;
        if (key != Keys.N && !(split && direction)) return false;
        if (Control.ModifierKeys != Keys.Alt || GetKeyState((int)Keys.LWin) < 0 ||
            GetKeyState((int)Keys.RWin) < 0) return false;
        foreach (var pane in panes.Values) {
            if (!pane.Host.ContainsFocus) continue;
            const long wasDown = 1L << 30;
            if ((msg.LParam.ToInt64() & wasDown) == 0)
                ToWeb(new { op = "paneKey", code = "Key" + key });
            return true;
        }
        return false;
    }

    sealed class Message
    {
        public string op {get;set;}
        public string id {get;set;}
        public string host {get;set;}
        public string cwd {get;set;}
        public string data {get;set;}
        public int x {get;set;}
        public int y {get;set;}
        public int width {get;set;}
        public int height {get;set;}
        public bool visible {get;set;}
        public bool focus {get;set;}
        public bool split {get;set;}
    }

    sealed class Pane : ITerminalConnection, IDisposable
    {
        readonly Embedded desk;
        readonly Message request;
        readonly Decoder decoder = Encoding.UTF8.GetDecoder();
        readonly TerminalControl terminal = new TerminalControl { AutoResize = true, Focusable = true };
        public readonly ElementHost Host = new ElementHost { TabStop=false };
        public event EventHandler<TerminalOutputEventArgs> TerminalOutput;
        bool opened, ready, disposed;
        uint rows, cols;
        string Id { get { return request.id; } }

        public Pane(Embedded desk, Message request)
        {
            this.desk = desk;
            this.request = request;
            // Initially offscreen so the child HWND is realized before SSH produces output.
            Host.SetBounds(-1000,-700,800,480);
            Host.BackColor=Color.FromArgb(21,24,22);
            Host.Child=terminal;
            desk.owner.Controls.Add(Host);
            Host.BringToFront();
            terminal.UpdateLayout();
            terminal.SetTheme(new TerminalTheme {
                DefaultForeground=0xe6ebe2, DefaultBackground=0x161815, DefaultSelectionBackground=0x586c44,
                ColorTable=new uint[]{0x151515,0x5964df,0x81c875,0x70b9da,0xd99369,0xe58ccb,0xcbbc51,0xdddddd,
                                      0x888888,0x7272ff,0xbfe68f,0x8bdfff,0xffba8b,0xffacef,0xf0d984,0xffffff}
            }, "Consolas", 12, System.Windows.Media.Color.FromRgb(21,24,22));
            terminal.Connection=this;
            terminal.Loaded+=delegate {
                if (!disposed && Host.ContainsFocus) terminal.Focus();
            };
            Host.Enter+=delegate { if (!disposed) desk.ToWeb(new {op="nativeFocused",id=Id}); };
        }

        public void Start()
        {
            if (opened || disposed) return;
            rows=(uint)(terminal.Rows>0 ? terminal.Rows : 24);
            cols=(uint)(terminal.Columns>0 ? terminal.Columns : 80);
            opened=true;
            desk.ToBridge(new {op="open",id=Id,kind="native",host=request.host,cwd=request.cwd,rows,cols});
        }
        public void Resize(uint newRows, uint newCols)
        {
            if (!opened||disposed||newRows<1||newCols<1||(newRows==rows&&newCols==cols)) return;
            rows=newRows;
            cols=newCols;
            desk.ToBridge(new {op="resize",id=Id,rows,cols});
        }
        public void WriteInput(string data)
        {
            if(opened&&!disposed&&!String.IsNullOrEmpty(data))
                desk.ToBridge(new {op="input",id=Id,data});
        }
        public void Output(string encoded)
        {
            byte[] bytes=Convert.FromBase64String(encoded);
            char[] chars=new char[Encoding.UTF8.GetMaxCharCount(bytes.Length)];
            int count=decoder.GetChars(bytes,0,bytes.Length,chars,0,false);
            var handler=TerminalOutput;
            if(count>0&&handler!=null) handler(this,new TerminalOutputEventArgs(new string(chars,0,count)));
            if(!ready) {ready=true; desk.ToWeb(new {op="nativeReady",id=Id});}
        }
        public void Layout(Message m)
        {
            var area=Rectangle.Intersect(desk.owner.ClientRectangle,new Rectangle(m.x,m.y,m.width,m.height));
            if (!m.visible || area.Width<48 || area.Height<32) { Host.Hide(); return; }
            if(Host.Bounds!=area) Host.Bounds=area;
            if(!Host.Visible) Host.Show();
            if(m.focus) {
                if (!Host.ContainsFocus) Host.Focus();
                terminal.Focus();
            }
        }
        public void ClipboardAction(bool copy)
        {
            try
            {
                if(copy){
                    string selected=terminal.GetSelectedText();
                    if(!String.IsNullOrEmpty(selected)) Clipboard.SetText(selected);
                } else {
                    string text=Clipboard.GetText();
                    if(text.IndexOfAny(new[]{'\r','\n'})>=0 &&
                        MessageBox.Show(desk.owner,"剪贴板包含换行，粘贴后可能立即执行。继续吗？",
                            "Workspace",MessageBoxButtons.YesNo)!=DialogResult.Yes) return;
                    WriteInput(text);
                    Host.Focus();terminal.Focus();
                }
            }
            catch(System.Runtime.InteropServices.ExternalException) { MessageBox.Show(desk.owner,"剪贴板暂不可用。"); }
        }
        public void Close()
        {
            if(!opened||disposed)return;
            opened=false;
            desk.ToBridge(new {op="close",id=Id});
        }
        public void Dispose()
        {
            if(disposed)return;
            disposed=true;
            Host.Dispose();
        }
    }

    public bool Handle(string text)
    {
        var m=json.Deserialize<Message>(text);
        if (m.op == "paneMode") { split = m.split; return true; }
        if (m.op == "focusWeb") { webView.Focus(); return true; }
        if(m.op==null||!m.op.StartsWith("native",StringComparison.Ordinal))return false;
        Pane pane;
        panes.TryGetValue(m.id,out pane);
        if(m.op=="nativeOpen"){
            if(pane!=null){pane.Close();pane.Dispose();panes.Remove(m.id);}
            panes[m.id]=new Pane(this,m);
            return true;
        }
        if(pane==null)return true;
        switch(m.op){
            case "nativeLayout": pane.Layout(m); break;
            case "nativeClose": pane.Close();pane.Dispose();panes.Remove(m.id);break;
            case "nativeCopy": case "nativePaste": pane.ClipboardAction(m.op=="nativeCopy");break;
            case "nativeInput": pane.WriteInput(m.data);break;
        }
        return true;
    }
    public bool Receive(string text)
    {
        if(panes.Count==0)return false;
        var m=json.Deserialize<Message>(text);
        Pane pane;
        if(m.id==null||!panes.TryGetValue(m.id,out pane))return false;
        if(m.op=="output"){pane.Output(m.data);return true;}
        if(m.op=="exit"){pane.Dispose();panes.Remove(m.id);}
        return false;
    }
    public void Dispose()
    {
        Application.RemoveMessageFilter(this);
        foreach(var pane in panes.Values)pane.Dispose();
        panes.Clear();
    }
}
