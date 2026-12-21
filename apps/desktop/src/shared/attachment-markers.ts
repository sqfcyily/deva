/** 文本类附件注入模型时的前缀标记（供历史重建识别为「附件」而非提问正文）。 */
export const ATTACH_TEXT_PREFIX = '[附件文件] '

/** 文件夹附件注入模型时的前缀标记：其后是绝对路径（首行），供历史重建识别为「文件夹」。 */
export const ATTACH_FOLDER_PREFIX = '[附件文件夹] '

/** 只给位置的文件附件注入模型时的前缀标记：其后是绝对路径（首行），供历史重建识别为「文件」。 */
export const ATTACH_PATH_PREFIX = '[附件文件路径] '
