"""Optional text formatting for completed or preview transcripts."""

import re


# Preserve whitespace-delimited paths and URLs, including Chinese file names.
_TECHNICAL = re.compile(r"(?<!\S)(\S*[/\\]\S*)")
_PUNCTUATION = re.compile(r"(?<=[一-鿿])[,.!?](?=[一-鿿]|\s|$)")
_FULL_WIDTH = str.maketrans(",.!?", "，。！？")


class TextPostprocessor:
    def __init__(self, replacements, *, normalize=False):
        self.converter = None
        if normalize:
            try:
                from opencc import OpenCC
            except ImportError as error:
                raise ValueError("Text normalization requires OpenCC. Run pip install opencc") from error
            self.converter = OpenCC("t2s")

        self.replacements = dict(replacements)
        self.pattern = None
        if self.replacements:
            sources = sorted(self.replacements, key=len, reverse=True)
            alternatives = "|".join(re.escape(source) for source in sources)
            # Chinese prose can touch a term directly. Avoid matching fragments
            # beside ASCII identifier characters, path separators or a namespace.
            self.pattern = re.compile(
                r"(?<![A-Za-z0-9_/\\.-])(?<!::)(?:"
                + alternatives
                + r")(?![A-Za-z0-9_/\\-]|::|\.[A-Za-z0-9_])"
            )

    def __call__(self, text):
        if self.converter is not None:
            parts = _TECHNICAL.split(text)
            for i in range(0, len(parts), 2):
                if parts[i]:
                    simplified = self.converter.convert(parts[i])
                    parts[i] = _PUNCTUATION.sub(lambda m: m.group().translate(_FULL_WIDTH), simplified)
            text = "".join(parts)
        if self.pattern is None:
            return text
        return self.pattern.sub(lambda match: self.replacements[match.group()], text)


# Keep commands, literal code and paths untouched, even when they end in Han text.
_LITERAL = re.compile(
    r"^\s*(?:[a-z][\w.-]*|[A-Z]\w*-\w+)\s|[/\\`|&$=<>#{}\[\]\r\n]|\s--?\w|[\w-]\.[一-鿿]"
)
_CLAUSE_BREAK = re.compile(
    r"(?<=[一-鿿]{2})(?<!之)[ \t]*(?=(?:然后|但是|所以)[一-鿿]{2})"
    r"|(?<=[一-鿿])[ \t]+(?=(?:可以吗|好吗|行吗|对吗|能不能|能听|能看))"
    r"|(?<=^你好)[ \t]*(?=能听|能看|请问|你能|我想)"
)
_QUESTION = re.compile(
    r"^(?:请问|为什么|怎么|如何|能不能|可不可以|能否|是不是)"
    r"|(?:吗|呢|好不好|行不行|对不对|怎么办|怎么回事)$"
)


def punctuate_chinese(text):
    """Add conservative boundaries to a completed chat utterance."""
    if _LITERAL.search(text):
        return text
    text = _CLAUSE_BREAK.sub("，", text)
    body = text.rstrip()
    if not re.search(r"[一-鿿]$", body):
        return text
    last_sentence = re.split(r"[。！？!?]", body)[-1].lstrip()
    mark = "？" if _QUESTION.search(last_sentence) else "。"
    return body + mark + text[len(body):]
