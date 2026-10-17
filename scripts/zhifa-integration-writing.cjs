let generate;
exports.configure = value => { generate = value; };
exports.generateContent = async (config, record) => generate ? generate({ topic: record.topic, imageNames: record.imagePaths || [], platform: record.douyinAccount ? 'douyin' : 'xiaohongshu' }) : require('zhifa-source/ai-writer.js').generateContent(config, record);
