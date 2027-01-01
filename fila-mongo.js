// Guarda a fila de vídeos no MongoDB (sobrevive aos reinícios do Render).

module.exports = function criarStoreMongo(mongoose) {
  const Trabalho = mongoose.model('Trabalho', new mongoose.Schema({
    tipo: {
      type: String,
      enum: ['novo', 'atualizar', 'r2'],
      required: true
    },

    pasta: String,
    orig: String,
    src: { type: String, required: true },
    capa: String,
    ext: String,
    semMarca: Boolean,

    estado: {
      type: String,
      enum: ['pendente', 'a-processar', 'feito', 'erro'],
      default: 'pendente'
    },

    tentativas: { type: Number, default: 0 },
    erro: { type: String, default: '' },
    nota: { type: String, default: '' },

    quando: { type: Date, default: Date.now },
    inicio: Date

  }, { timestamps: true, versionKey: false }));

  const RESERVA = 12 * 60 * 1000;

  return {
    async adicionar(j) {
      const ja = await Trabalho.findOne({
        tipo: j.tipo,
        src: j.src,
        estado: { $in: ['pendente', 'a-processar'] }
      }).lean();

      if (ja) return false;

      await Trabalho.deleteMany({
        tipo: j.tipo,
        src: j.src,
        estado: 'erro'
      });

      await Trabalho.create(j);
      return true;
    },

    reivindicar() {
      const agora = new Date();

      return Trabalho.findOneAndUpdate(
        {
          $or: [
            { estado: 'pendente', quando: { $lte: agora } },
            {
              estado: 'a-processar',
              inicio: { $lt: new Date(agora - RESERVA) }
            }
          ]
        },
        {
          $set: { estado: 'a-processar', inicio: agora },
          $inc: { tentativas: 1 }
        },
        { sort: { createdAt: 1 }, new: true }
      ).lean();
    },

    concluir: (id, nota) =>
      Trabalho.updateOne(
        { _id: id },
        { $set: { estado: 'feito', nota, erro: '' } }
      ),

    falhou: (id, msg, { definitivo, espera }) =>
      Trabalho.updateOne(
        { _id: id },
        definitivo
          ? { $set: { estado: 'erro', erro: msg } }
          : {
              $set: {
                estado: 'pendente',
                erro: msg,
                quando: new Date(Date.now() + espera)
              }
            }
      ),

    devolver: id =>
      Trabalho.updateOne(
        { _id: id, estado: 'a-processar' },
        {
          $set: { estado: 'pendente' },
          $inc: { tentativas: -1 }
        }
      ),

    async resumo() {
      const c = Object.fromEntries(
        (await Trabalho.aggregate([
          { $group: { _id: '$estado', n: { $sum: 1 } } }
        ])).map(x => [x._id, x.n])
      );

      const erros = await Trabalho.find(
        { estado: 'erro' },
        { src: 1, erro: 1 }
      ).sort({ updatedAt: -1 }).limit(5).lean();

      return {
        pendentes: c.pendente || 0,
        aProcessar: c['a-processar'] || 0,
        feitos: c.feito || 0,
        erros: c.erro || 0,
        ultimosErros: erros.map(e => ({
          src: e.src,
          erro: e.erro
        }))
      };
    },

    repetirErros: () =>
      Trabalho.updateMany(
        { estado: 'erro' },
        {
          $set: {
            estado: 'pendente',
            tentativas: 0,
            quando: new Date(),
            erro: ''
          }
        }
      ),

    limparAntigos: () =>
      Trabalho.deleteMany({
        estado: 'feito',
        updatedAt: { $lt: new Date(Date.now() - 14 * 864e5) }
      })
  };
};
